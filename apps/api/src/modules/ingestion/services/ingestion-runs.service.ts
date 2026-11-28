import { IngestionError } from '../errors/ingestion-error';
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { QueryRunner } from 'typeorm';
import type { SafeIngestionFailure } from '@youth-kkultong/shared';
import { safeIngestionFailureSchema } from '@youth-kkultong/shared';
import { IngestionRunRepository } from '../repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import { describeFailure, IngestionLogService, logResult } from './ingestion-log.service';
import type { IngestionLogEntry } from './ingestion-log.service';
import { IngestionConnection, IngestionLockService, throwCollectedErrors } from './ingestion-lock.service';
import type { IngestionRun } from '../entities/ingestion-run.entity';

/** 실제 잠금 보유 여부와 DB에 남은 실행 기록을 구분해 담은 수집 상태 확인 결과 */
export interface IngestionRecoveryState {
  isRunning: boolean | null;
  activityWarning: 'STATE_UNVERIFIED' | 'LOCK_WITHOUT_RUN' | null;
  currentRun: IngestionRun | null;
  lastRun: IngestionRun | null;
}

/** 실행 상태 확인과 후속 기록 조회가 모두 실패했을 때 외부로 던지는 503 계열 오류 */
export class IngestionRunRecoveryError extends ServiceUnavailableException {
  readonly stage = 'RUN_STATE';
  constructor(readonly reason: 'STATE_UNVERIFIED' | 'OPERATION_TIMEOUT') {
    super(`수집 실행 상태 확인 실패: ${reason}`);
    this.name = 'IngestionRunRecoveryError';
  }
}

/** 남은 실행 기록 정리와 종료 상태 확정을 맡는 서비스 */
@Injectable()
export class IngestionRunsService {
  private readonly logger = new Logger(IngestionRunsService.name);

  constructor(
    @Inject(IngestionRunRepository) private readonly runRepository: IngestionRunRepository,
    @Inject(IngestionLogService) private readonly logService: IngestionLogService,
    @Inject(IngestionLockService) private readonly lockService: IngestionLockService,
  ) {}

  /** 새 연결로 수집 잠금과 실행 기록을 점검하고 중단된 실행의 기록을 정리 */
  async recover(): Promise<IngestionRecoveryState> {
    try {
      // inspectLock = true를 넘겨 수집 잠금 획득 가능 여부를 함께 확인
      return await this.withRecoveryConnection(async (runner, acquired) => {
        // 잠금을 직접 잡았다면 이전 세션이 남긴 미완료 실행 기록을 먼저 정리
        if (acquired) await this.recoverWhileLocked(runner);
        // 잠금을 못 잡았을 때만 현재 잠금을 쥔 세션과 연결된 활성 실행 기록을 조회
        const owner = acquired ? null : await this.lockService.findOwner(runner);
        const currentRun = owner ? await this.runRepository.findActiveByOwner(runner.manager, owner) : null;
        return {
          isRunning: !acquired,
          currentRun,
          // 잠금이 잡혀 있는데 연결된 활성 실행 행이 없으면 비정상 잠금 상태로 경고 표시
          activityWarning: !acquired && !currentRun ? 'LOCK_WITHOUT_RUN' : null,
          lastRun: await this.runRepository.findLatest(runner.manager),
        };
      }, true);
    } catch (error) {
      const reason = error instanceof IngestionRunRecoveryError ? error.reason : 'STATE_UNVERIFIED';
      // 경고 로그 출력 자체가 실패하더라도 최근 실행 이력 조회는 멈추지 않음
      try { this.logger.warn(`수집 상태 확인 실패: RUN_STATE / ${reason}`); }
      catch { /* 경고 로그 출력 실패 무시 */ }

      // 잠금 조회나 실행 기록 정리 중 망가졌을 수 있는 연결은 버리고, 새 연결로 최근 기록만 최소 조회
      const lastRun = await this.withRecoveryConnection((runner) => this.runRepository.findLatest(runner.manager));
      return { isRunning: null, activityWarning: 'STATE_UNVERIFIED', currentRun: null, lastRun };
    }
  }

  /** 이미 수집 잠금을 확보한 연결 안에서 미완료(ACCEPTED, RUNNING), 미커밋(UNKNOWN) 건을 정리하고 소유자 정보를 반환 */
  async recoverWhileLocked(runner: QueryRunner): Promise<IngestionRunOwner> {
    // 이미 열린 트랜잭션이 있으면 꼬여버리기 때문에 즉시 중단
    if (runner.isTransactionActive) throw new IngestionError('RUN_STATE', 'STATE_UNVERIFIED');
    const owner = await this.lockService.getOwner(runner);
    await runner.startTransaction();

    // 정리 대상 실행 행을 잠근 뒤 미완료 상태를 정리
    for (const { run, owner } of await this.runRepository.lockForRecovery(runner.manager)) {
      // 끝맺지 못한 채 멈춘 실행은 프로세스 중단으로 기록
      if (run.status === 'ACCEPTED' || run.status === 'RUNNING') {
        await this.runRepository.markInterrupted(runner.manager, run.id, owner, [
          { stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' },
        ]);
      // 실행 상태는 끝났지만 DB 커밋 반영 여부가 불확실했던 건은 실제 결과 기준으로 확정
      } else if (run.commitOutcome === 'UNKNOWN') {
        await this.runRepository.resolveUnknown(runner.manager, run.id, owner);
      }
    }

    await runner.commitTransaction();
    return owner;
  }

  /** 실행 상태 확인과 기록 정리에 쓸 DB 연결을 열고 검사한 뒤, 오류 발생 시 연결을 폐기하고 표준 오류로 변환 */
  private async withRecoveryConnection<T>(
    work: (runner: QueryRunner, acquired: boolean) => Promise<T>, inspectLock = false,
  ): Promise<T> {
    const connection = this.lockService.createConnection();
    const errors: unknown[] = [];
    try {
      await connection.connect();
      // inspectLock이 true일 때만 잠금 시도를 하고, false면 읽기/점검 전용 연결로 사용
      const acquired = inspectLock && await connection.tryLock(false);
      const result = await work(connection.runner, acquired);
      // 연결 상태나 타임아웃 이상 여부를 점검
      connection.check();
      // 콜백이 트랜잭션을 열어 둔 채 끝냈다면 미확정 상태로 간주하고 오류 발생
      if (connection.runner.isTransactionActive) throw new IngestionError('RUN_STATE', 'STATE_UNVERIFIED');
      await connection.close(errors);
      throwCollectedErrors(errors);
      return result;
    } catch (error) {
      // 중간에 실패한 연결은 재사용하지 않고 폐기
      await connection.discard(errors);
      const timedOut = error instanceof IngestionError && error.reason === 'OPERATION_TIMEOUT';
      throw new IngestionRunRecoveryError(timedOut ? 'OPERATION_TIMEOUT' : 'STATE_UNVERIFIED');
    }
  }

  /** 별도의 종료 전용 연결로 실행 행을 잠그고 최종 성공/실패 기록과 자원 정리를 수행 */
  async finish(
    entry: IngestionLogEntry,
    owner: IngestionRunOwner,
    original: Pick<IngestionConnection, 'close'>,
    errors: unknown[],
  ): Promise<void> {
    // 종료 기록을 안전하게 남기기 위해 5초 연결 타임아웃으로 새 DB 연결 생성
    const connection = this.lockService.createConnection(5000);
    const finishErrors: unknown[] = [];
    const finalEntry: IngestionLogEntry = { ...entry, event: 'RUN_FINISHED' };

    try {
      await connection.connect();
      // 종료 트랜잭션 전체가 20초 안에 끝나도록 제한하며 실행
      await connection.wait(this.finishTransaction(connection, original, owner, finalEntry, errors), 20000);
    } catch (error) {
      const timedOut = error instanceof IngestionError && error.reason === 'OPERATION_TIMEOUT';
      finishErrors.push(new IngestionError('RUN_STATE', timedOut ? 'OPERATION_TIMEOUT' : 'RECORD_WRITE_FAILED'));
      // 종료 트랜잭션 중 실패했으면 종료용 연결 폐기
      await connection.discard(finishErrors);
    } finally {
      // 종료 처리 도중 실패했어도 수집 연결 정리를 시도하고 종료용 연결도 반환
      // 앞서 닫은 수집 연결은 최초 close() 작업을 다시 기다림
      await original.close(errors);
      await connection.close(finishErrors);
    }

    // 종료 기록 자체에 실패한 경우 최종 로그를 FAILED / RUN_STATE로 남기고 오류를 던짐
    if (finishErrors.length) {
      finalEntry.status = 'FAILED';
      finalEntry.stage = 'RUN_STATE';
      finalEntry.failures = [...errors, ...finishErrors].flatMap((error) => describeFailure(error, entry.stage));
      await this.logService.write(finalEntry, 'warning');
      throwCollectedErrors(finishErrors);
    } else {
      // 종료 기록 정상 반영되었으면 최종 로그 기록
      await this.logService.write(finalEntry);
    }
  }

  /** 트랜잭션 안에서 실행 행을 잠근 뒤 원래 수집 연결을 닫고 최종 상태를 DB에 확정 */
  private async finishTransaction(
    connection: IngestionConnection, original: Pick<IngestionConnection, 'close'>,
    owner: IngestionRunOwner, entry: IngestionLogEntry, errors: unknown[],
  ): Promise<void> {
    const { runner } = connection;
    const { runId } = entry;

    await runner.startTransaction();
    // 잠금 대기, 쿼리 실행, 트랜잭션 방치 시간 제한을 걸어 DB 교착이나 무한 대기를 방지
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query("SET LOCAL statement_timeout = '5s'");
    await runner.query("SET LOCAL idle_in_transaction_session_timeout = '20s'");

    // 이 실행 행을 조회 및 잠금
    const run = await this.runRepository.lockForFinish(runner.manager, runId, owner);
    connection.check();
    // DB에 기록된 실제 커밋 결과와 집계 수치를 로그 엔트리에 반영
    Object.assign(entry, logResult(run.commitOutcome, run.result));

    // 실행 행을 잠근 상태에서 수집 연결을 반환해 세션 잠금 해제
    // 다음 수집이 시작되어도 이 실행 행의 상태 정리는 아래 종료 트랜잭션이 끝날 때까지 대기
    await original.close(errors);
    connection.check();

    // 앞선 단계에서 오류가 없었더라도 DB 커밋 결과가 COMMITTED가 아니면 성공으로 인정하지 않음
    if (!errors.length && run.commitOutcome !== 'COMMITTED') {
      errors.push(new IngestionError('RUN_STATE', 'RECORD_WRITE_FAILED'));
    }

    // 발생 오류들을 안전한 로그 스키마 형태로 정규화
    const failures: SafeIngestionFailure[] = errors.flatMap((error) => describeFailure(error, entry.stage))
      .map(({ stage, reason, pageNum, attempts, httpStatus, code }) => {
        const parsed = safeIngestionFailureSchema.safeParse({ stage, reason, pageNum, attempts, httpStatus, code });
        return parsed.success ? parsed.data : { stage: entry.stage, reason: 'UNEXPECTED_ERROR' };
      });

    // 실패 내역이 있으면 FAILED로, 없으면 SUCCESS로 실행 행 상태 확정
    if (failures.length) await this.runRepository.markFailed(runner.manager, runId, owner, failures[0].stage, failures);
    else await this.runRepository.markSuccess(runner.manager, runId, owner);
    connection.check();

    // 실행 행의 종료 상태를 커밋하고, 이 트랜잭션이 잡은 실행 행 잠금 해제
    await runner.commitTransaction();
    connection.check();

    entry.failures = failures;
    entry.status = failures.length ? 'FAILED' : 'SUCCESS';
    entry.stage = failures[0]?.stage ?? 'COMPLETE';
  }
}