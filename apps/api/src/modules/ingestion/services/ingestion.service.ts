import { ConflictException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { IngestionRunTrigger, IngestionRunView, IngestionSource } from '@youth-kkultong/shared';
import type { IngestionRun } from '../entities/ingestion-run.entity';
import { isRetryableConflict } from '../../../database/postgres-error';
import { PolicyCollectionCommitError, PolicyCollectionWriteService } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionSaveResult } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionInput } from '../../policies/types/policy-write.types';
import { IngestionError } from '../errors/ingestion-error';
import { IngestionRunRepository } from '../repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import { IngestionConnection, throwCollectedErrors } from '../connection/ingestion-connection';
import { IngestionLockService } from '../connection/ingestion-lock.service';
import type { IngestionLockResult } from '../connection/ingestion-lock.service';
import { createRunProgress, describeFailure, IngestionLogService, logResult } from './ingestion-log.service';
import type { IngestionLogEntry } from './ingestion-log.service';
import { PolicyCollectorService } from './policy-collector.service';
import { IngestionRunsService } from './ingestion-runs.service';

/** 접수 후 실행과 종료 정리까지 같은 연결과 잠금을 이어받을 내부 실행 정보 */
interface AcceptedRun {
  connection: IngestionConnection;
  owner: IngestionRunOwner;
  progress: IngestionLogEntry;
}

/** 새 실행, 이미 확인된 접수와 다른 실행의 잠금 점유를 구분하는 접수 결과 */
type RunAcceptance =
  | { status: 'ACCEPTED'; run: IngestionRun; execution: AcceptedRun } // 새 접수를 받고 잠금 획득한 상태
  | { status: 'RECORDED'; run: IngestionRunView; created: boolean } // DB 실행 기록을 이미 확인한 상태
  | { status: 'ALREADY_RUNNING'; currentRunId: string | null }; // 이미 실행중인 상태

/** 수집의 잠금 획득부터 저장과 종료 기록까지 진행 */
@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);
  constructor(
    @Inject(PolicyCollectorService) private readonly collector: PolicyCollectorService,
    @Inject(IngestionLockService) private readonly lockService: IngestionLockService,
    @Inject(PolicyCollectionWriteService) private readonly collectionWriteService: PolicyCollectionWriteService,
    @Inject(IngestionLogService) private readonly logService: IngestionLogService,
    @Inject(IngestionRunsService) private readonly runsService: IngestionRunsService,
    @Inject(IngestionRunRepository) private readonly runRepository: IngestionRunRepository,
  ) {}

  /** 웹 요청 수집: 접수 결과를 반환하고, 이후 실행과 예외 처리는 서비스에서 계속 소유 */
  async startWebRun(
    requestId: string,
    requestedBy: string,
    source: IngestionSource = 'youthcenter',
  ): Promise<{ run: IngestionRunView; created: boolean }> {
    try {
      // 실행 접수
      const accepted = await this.acceptRun(source, 'WEB', { requestId, requestedBy });
      if (accepted.status === 'RECORDED') return { run: accepted.run, created: accepted.created };
      if (accepted.status === 'ALREADY_RUNNING') {
        throw new ConflictException({ code: 'INGESTION_ALREADY_RUNNING', currentRunId: accepted.currentRunId });
      }

      // 위에서 접수된 실행의 연결을 전달. HTTP 응답과 별개로 (수집-종료)까지 진행
      void this.executeRun(accepted.execution).catch((error: unknown) => {
        // 실행 기록과 파일 로그 처리 후 남은 오류는 안전한 코드만 진단
        try { this.logger.error(`웹 수집 종료 오류: ${describeFailure(error, 'RUN_STATE').map(({ stage, reason }) => `${stage}/${reason}`).join(', ')}`); }
        catch { /* 실행 기록과 파일 로그에 남은 진단 보존 */ }
      });
      return { run: this.runsService.toView(accepted.run)!, created: true };
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException();
    }
  }

  /** 명령줄/예약 수집: 접수 이후 실제 실행의 전체 완료까지 대기 */
  async importPolicies(
    trigger: Extract<IngestionRunTrigger, 'CLI' | 'CRON'> = 'CLI',
    source: IngestionSource = 'youthcenter',
  ): Promise<IngestionLockResult<PolicyCollectionSaveResult>> {
    // 실행 접수
    const accepted = await this.acceptRun(source, trigger);
    if (accepted.status === 'ALREADY_RUNNING') return { status: 'ALREADY_RUNNING' };
    if (accepted.status !== 'ACCEPTED') throw new IngestionError('RUN_STATE', 'RECORD_WRITE_FAILED');

    // 위에서 접수된 실행의 연결을 전달하여 (수집-종료)까지 진행
    return this.executeRun(accepted.execution);
  }

  /** 중복 확인, 잠금 획득과 접수 확정 후 실행 단계에 연결 소유권 전달 */
  private async acceptRun(
    source: IngestionSource, trigger: IngestionRunTrigger, web?: { requestId: string; requestedBy: string },
  ): Promise<RunAcceptance> {
    // 웹 요청인 경우, 중복 실행 체크
    if (web) {
      const existing = await this.runsService.findByRequestId(web.requestId, source);
      if (existing) return { status: 'RECORDED', run: existing, created: false };
    }

    const connection = this.lockService.createConnection({ source });
    const { runner } = connection;
    const progress = createRunProgress(source, trigger);
    const errors: unknown[] = [];
    // 새 실행이 연결을 넘겨받거나 복구 절차에서 종료한 경우 접수 단계의 정리를 생략
    let cleanupOwner: 'ACCEPTANCE' | 'EXECUTION' | 'RECOVERY' = 'ACCEPTANCE';

    try {
      await connection.connect();
      const acquired = await connection.tryLock();

      // 웹 요청 두 개가 같은 requestId로 거의 동시에 접수됐을 수 있어서 requestId로 다시 확인
      if (web) {
        const existing = await this.runRepository.findByRequestId(runner.manager, web.requestId, source);
        if (existing) return { status: 'RECORDED', run: this.runsService.toView(existing)!, created: false };
      }

      // 이미 확보한 조회 연결에서 실제 잠금 소유자와 대응하는 실행 확인
      if (!acquired) {
        const owner = web ? await this.lockService.findOwner(runner, source) : null;
        const current = owner ? await this.runRepository.findActiveByOwner(runner.manager, owner) : null;
        return { status: 'ALREADY_RUNNING', currentRunId: current?.id ?? null };
      }

      // 이전 실행의 미완료 건을 먼저 정리
      progress.stage = 'RUN_STATE';
      const owner = await this.runsService.recoverWhileLocked(runner, source);

      const execution = { connection, owner, progress };
      let run: IngestionRun;
      try {
        run = await recordRunWrite(this.runRepository.createAccepted(runner.manager, {
          trigger, owner, requestId: web?.requestId ?? null, requestedBy: web?.requestedBy ?? null,
        }));
      } catch (error) {
        if (!web) throw error;
        // 접수 응답을 잃었다면 기존 연결을 폐기한 뒤 별도 연결로 접수 여부를 확인
        await connection.discard(errors);
        const confirmed = await this.runsService.findByRequestId(web.requestId, source);
        if (!confirmed) throw error;

        cleanupOwner = 'RECOVERY';
        progress.runId = confirmed.id;
        return await this.finishLostAcceptance(execution, error, errors);
      }

      progress.runId = run.id;
      cleanupOwner = 'EXECUTION';
      return { status: 'ACCEPTED', run, execution };
    } catch (error) {
      errors.push(error);
      throw error;
    } finally {
      if (cleanupOwner === 'ACCEPTANCE') {
        // 중복 요청과 접수 실패는 실행 단계로 넘어가지 않으므로 여기서 잠금과 연결을 정리
        await connection.endTransaction(errors);
        await connection.close(errors);
        const failures = errors.flatMap((error) => describeFailure(error, progress.stage));
        await this.logService.write({
          ...progress, event: 'RUN_FINISHED', failures,
          status: errors.length ? 'FAILED' : 'ALREADY_RUNNING', stage: failures[0]?.stage ?? 'LOCK',
        });
        throwCollectedErrors(errors);
      }
    }
  }

  /** 한 번 접수한 실행의 단계 전환, 수집, 변환, 저장과 종료를 순서대로 진행 */
  private async executeRun(execution: AcceptedRun): Promise<IngestionLockResult<PolicyCollectionSaveResult>> {
    const { connection, owner, progress } = execution;
    const { manager } = connection.runner;
    const errors: unknown[] = [];

    try {
      await this.logService.write(progress);
      await recordRunWrite(this.runRepository.markRunning(manager, progress.runId, owner));

      // 외부 API 호출
      await this.updateStage(execution, 'API');
      const collected = await this.collector.fetchPolicies(
        owner.source,
        (attempt) => this.logService.writePageAttempt(progress, attempt)
      );

      // 수집한 정책 변환
      await this.updateStage(execution, 'TRANSFORMATION');
      const policies = await this.collector.transformPolicies(manager, collected);

      // 정책 저장
      const result = await this.savePolicies(execution, policies);
      Object.assign(progress, logResult('COMMITTED', result));
      await this.logService.write({ ...progress, event: 'WORK_FINISHED', status: 'SUCCESS' });

      // 수집 결과 반환
      return { status: 'COMPLETED', value: result };
    } catch (error) {
      errors.push(error);
      await this.handleFailure(execution, error, errors);
      throw error;
    } finally {
      // 종료 기록 및 연결 정리
      await this.finishRun(execution, errors);
      throwCollectedErrors(errors);
    }
  }

  /** 로그와 DB 실행 기록을 같은 수집 단계로 전환 */
  private async updateStage({ connection, progress, owner }: AcceptedRun, stage: 'API' | 'TRANSFORMATION') {
    progress.stage = stage;
    await recordRunWrite(this.runRepository.updateStage(connection.runner.manager, progress.runId, owner, stage));
  }

  /** 출처 잠금을 다시 확인한 뒤 같은 연결에서 정책과 실행 결과를 함께 저장 */
  private async savePolicies(
    { connection, owner, progress }: AcceptedRun,
    policies: PolicyCollectionInput[],
  ) {
    const { runner } = connection;
    const { runId } = progress;
    progress.stage = 'DATABASE';

    // 수집때의 DB 연결이 아직 이 출처의 중복 수집 방지 잠금을 보유하는지 확인
    // 수집 도중 연결이 바뀌거나 잠금이 풀렸다면 다른 실행의 결과를 덮어쓸 수 있어 저장 중단
    const currentOwner = await this.lockService.getOwner(runner, owner.source);
    if (currentOwner.pid !== owner.pid || currentOwner.backendStart !== owner.backendStart) {
      throw new IngestionError('LOCK', 'STATE_UNVERIFIED');
    }

    // 모든 묶음과 재시도가 같은 시각을 사용
    const [{ collectedAt }] = await runner.query('SELECT clock_timestamp() AS "collectedAt"');

    // UNKNOWN 상태로 등록
    await recordRunWrite(this.runRepository.markCommitUnknown(runner.manager, runId, owner));
    Object.assign(progress, logResult('UNKNOWN', null));

    // 정책 저장
    return this.collectionWriteService.runCollectionTransaction(runner,
      {
        source: owner.source,
        policies,
        collectedAt,
        onSaveAttempt: (attempt, previous) => this.logService.writeSaveAttempt(progress, attempt, previous),
        saveRunResult: (manager, result) => recordRunWrite(this.runRepository.saveCommittedResult(manager, runId, owner, result, collectedAt)),
      }
    );
  }

  /** 저장 오류가 났을 때 미반영이 확실한 경우에만 실행 기록을 변경 */
  private async handleFailure({ connection, owner, progress }: AcceptedRun, error: unknown, errors: unknown[]) {
    const { runner } = connection;
    if (hasUnknownCommit(error)) {
      // 커밋 응답이 사라지면 재시도하지 않고 별도 종료 연결에서 반영 여부를 확인
      await connection.discard(errors);
    } else if (progress.commitOutcome === 'UNKNOWN' && !runner.isTransactionActive && !runner.isReleased) {
      try {
        await recordRunWrite(this.runRepository.markNotCommitted(runner.manager, progress.runId, owner));
        Object.assign(progress, logResult('NOT_COMMITTED', null));
      } catch (recordError) {
        errors.push(recordError);
      }
    }
    await this.logService.write({
      ...progress, event: 'WORK_FINISHED', status: 'FAILED', failures: describeFailure(error, progress.stage),
    });
  }

  /** 접수 행은 남았지만 응답을 잃은 웹 요청을 실패로 마무리하고 실제 실행 기록을 반환 */
  private async finishLostAcceptance(execution: AcceptedRun, error: unknown, errors: unknown[]): Promise<RunAcceptance> {
    const { progress } = execution;
    errors.push(error);
    try {
      await this.logService.write({
        ...progress, event: 'WORK_FINISHED', status: 'FAILED', failures: describeFailure(error, progress.stage),
      });
    } finally {
      await this.finishRun(execution, errors);
    }
    const { run } = await this.runsService.findById(progress.runId);
    return { status: 'RECORDED', run, created: true };
  }

  /** 남은 트랜잭션을 정리하고 별도 연결에서 실행 결과를 확정 */
  private async finishRun({ connection, owner, progress }: AcceptedRun, errors: unknown[]): Promise<void> {
    await connection.endTransaction(errors);
    try { await this.runsService.finish(progress, owner, connection, errors); }
    catch (error) { errors.push(error); }
    // 종료 기록을 남기기 전에 실패해도 원래 연결은 반환. 이미 닫았다면 같은 정리 결과를 대기
    await connection.close(errors);
  }
}

/** 집계 오류(AggregateError)로 감싸진 경우까지 포함해 커밋 미확정 오류 여부 판별 */
function hasUnknownCommit(error: unknown): boolean {
  return error instanceof PolicyCollectionCommitError
    || (error instanceof AggregateError && error.errors.some(hasUnknownCommit));
}

/** 재시도 가능한 DB 충돌은 그대로 통과하고, 실행 상태 기록 실패를 표준 오류로 변환 */
async function recordRunWrite<T>(write: Promise<T>): Promise<T> {
  try { return await write; }
  catch (error) {
    // 재시도 가능한 에러: 상위에서 처리할 수 있도록 원본 오류를 그대로 반환
    if (isRetryableConflict(error)) throw error;
    // 작업 시간 초과와 일반 기록 실패를 구분해 실행 상태 단계 오류로 감쌈
    const timedOut = error instanceof IngestionError && error.reason === 'OPERATION_TIMEOUT';
    throw new IngestionError('RUN_STATE', timedOut ? 'OPERATION_TIMEOUT' : 'RECORD_WRITE_FAILED');
  }
}
