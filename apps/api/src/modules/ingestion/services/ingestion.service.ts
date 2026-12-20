import { ConflictException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { IngestionRunTrigger, IngestionRunView, IngestionSource } from '@youth-kkultong/shared';
import { randomUUID } from 'node:crypto';
import type { EntityManager, QueryRunner } from 'typeorm';
import type { IngestionRun } from '../entities/ingestion-run.entity';
import { isRetryableCollectionConflict, PolicyCollectionCommitError, PolicyCollectionWriteService } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionSaveResult } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionInput } from '../../policies/types/policy-write.types';
import { IngestionError } from '../errors/ingestion-error';
import { IngestionRunRepository } from '../repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import { Gov24Client } from '../gov24/gov24.client';
import { transformGov24CollectionPolicy } from '../gov24/gov24-policy.transform';
import { YouthCenterClient } from '../youth-center/youth-center.client';
import { transformYouthCenterCollectionPolicy } from '../youth-center/youth-center-policy.transform';
import { RegionRepository } from '../../meta/repositories/region.repository';
import { IngestionLockService, throwCollectedErrors } from './ingestion-lock.service';
import type { IngestionConnection, IngestionLockResult } from './ingestion-lock.service';
import { describeFailure, IngestionLogService, logResult } from './ingestion-log.service';
import type { IngestionLogEntry } from './ingestion-log.service';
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
    @Inject(YouthCenterClient) private readonly youthCenterClient: YouthCenterClient,
    @Inject(IngestionLockService) private readonly lockService: IngestionLockService,
    @Inject(PolicyCollectionWriteService) private readonly collectionWriteService: PolicyCollectionWriteService,
    @Inject(IngestionLogService) private readonly logService: IngestionLogService,
    @Inject(IngestionRunsService) private readonly runsService: IngestionRunsService,
    @Inject(IngestionRunRepository) private readonly runRepository: IngestionRunRepository,
    @Inject(RegionRepository) private readonly regions: RegionRepository,
    @Inject(Gov24Client) private readonly gov24Client: Gov24Client,
  ) {}

  /** 웹 요청 수집: 접수 결과를 반환하고, 이후 실행과 예외 처리는 서비스에서 계속 소유 */
  async startWebRun(
    requestId: string, requestedBy: string, source: IngestionSource = 'youthcenter',
  ): Promise<{ run: IngestionRunView; created: boolean }> {
    try {
      const accepted = await this.acceptRun(source, 'WEB', { requestId, requestedBy });
      if (accepted.status === 'RECORDED') return { run: accepted.run, created: accepted.created };
      if (accepted.status === 'ALREADY_RUNNING') {
        throw new ConflictException({ code: 'INGESTION_ALREADY_RUNNING', currentRunId: accepted.currentRunId });
      }

      // 접수된 실행의 연결을 그대로 넘기고, HTTP 응답과 별개로 종료까지 진행
      void this.executeAcceptedRun(accepted.execution).catch((error: unknown) => {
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
    const accepted = await this.acceptRun(source, trigger);
    if (accepted.status === 'ALREADY_RUNNING') return { status: 'ALREADY_RUNNING' };
    if (accepted.status !== 'ACCEPTED') throw new IngestionError('RUN_STATE', 'RECORD_WRITE_FAILED');

    return this.executeAcceptedRun(accepted.execution);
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

    // 잠금 유지와 실행 기록과 본 저장을 함께 다룰 전용 DB 연결 관리 객체 생성
    const connection = this.lockService.createConnection(undefined, source);
    const { runner } = connection;
    const errors: unknown[] = [];
    // 단계별 결과를 추적하는 진행 상태
    const progress: IngestionLogEntry = {
      runId: randomUUID(), source, trigger, event: 'RUN_STARTED', stage: 'LOCK', status: 'RUNNING', saveAttempts: 0,
      counts: { NEW: 0, CHANGED: 0, UNCHANGED: 0 }, missingCount: 0, reviewCreatedCount: 0,
      reviewSupersededCount: 0, commitOutcome: 'NOT_COMMITTED', saved: false,
    };
    // 새 실행(executeAcceptedRun)에 연결을 넘겼는지 여부 경우
    let handedOff = false;
    // 접수 응답을 잃었지만, DB에서 접수 기록을 다시 찾았는지 여부
    let recoveredRun = false;

    try {
      // DB 연결을 진행하고, 수집이 이미 돌고 있으면 즉시 중단 및 반환
      await connection.connect();
      const acquired = await connection.tryLock();

      // 웹 요청 두 개가 같은 requestId로 거의 동시에 접수됐을 수 있어서 requestId로 다시 확인
      if (web) {
        const existing = await this.runRepository.findByRequestId(runner.manager, web.requestId, source);
        if (existing) return { status: 'RECORDED', run: this.runsService.toView(existing)!, created: false };
      }

      // 이미 확보한 조회 연결에서 실제 잠금 소유자와 대응하는 실행 확인
      if (!acquired) {
        const owner = web ? await this.lockService.findOwner(runner, false, source) : null;
        const current = owner ? await this.runRepository.findActiveByOwner(runner.manager, owner) : null;
        return { status: 'ALREADY_RUNNING', currentRunId: current?.id ?? null };
      }

      // 이전 실행의 미완료 건을 먼저 정리
      progress.stage = 'RUN_STATE';
      const owner = await this.runsService.recoverWhileLocked(runner, source);

      // 이후 이번 실행을 ACCEPTED 상태로 DB에 등록
      let run: IngestionRun;
      try {
        // 자동 COMMIT 응답이 돌아와야 정상 실행 대상으로 전달
        run = await recordRunWrite(this.runRepository.createAccepted(runner.manager, {
          trigger, owner, requestId: web?.requestId ?? null, requestedBy: web?.requestedBy ?? null,
        }));
      } catch (error) {
        if (!web) throw error;
        // 불명확한 INSERT가 늦게 이어지지 않도록 연결을 폐기한 후 별도 연결로 확인
        await connection.discard(errors);
        const confirmed = await this.runsService.findByRequestId(web.requestId, source);
        if (!confirmed) throw error;

        recoveredRun = true;
        progress.runId = confirmed.id;
        errors.push(error);
        await this.logService.write({ ...progress, event: 'WORK_FINISHED', status: 'FAILED', failures: describeFailure(error, progress.stage) });
        await this.finishAcceptedRun({ connection, owner, progress }, errors);
        return { status: 'RECORDED', run: (await this.runsService.findById(confirmed.id)).run, created: true };
      }

      // 여기부터는 실행이 공식 접수된 상태이므로 이후 실패 시 종료 기록과 정리가 필요함
      progress.runId = run.id;
      handedOff = true;
      return { status: 'ACCEPTED', run, execution: { connection, owner, progress } };
    } catch (error) {
      errors.push(error);
      throw error;
    } finally {
      if (!handedOff) {
        // 중복과 접수 실패의 연결은 여기서 정리. 복구된 접수의 종료 처리는 위에서 완료
        await connection.endTransaction(errors);
        await connection.close(errors);
        if (!recoveredRun) {
          // 실행 접수 전에 막혔거나 실패한 경우(중복 실행 또는 초기 단계 오류) 종료 로그만 기록
          const failures = errors.flatMap((error) => describeFailure(error, progress.stage));
          await this.logService.write({ ...progress, event: 'RUN_FINISHED', failures,
            status: errors.length ? 'FAILED' : 'ALREADY_RUNNING', stage: failures[0]?.stage ?? 'LOCK' });
          // 모아 둔 오류가 있으면 호출부로 전달
          throwCollectedErrors(errors);
        }
      }
    }
  }

  /** 접수 단계가 넘긴 잠금 연결에서 수집과 저장을 실행하고 종료까지 정리 */
  private async executeAcceptedRun(execution: AcceptedRun): Promise<IngestionLockResult<PolicyCollectionSaveResult>> {
    const { connection, owner, progress } = execution;
    const { runner } = connection;
    const errors: unknown[] = [];
    try {
      await this.logService.write(progress);
      // 수집 본 작업 시작 직전에 실행 상태를 RUNNING으로 전환
      await recordRunWrite(this.runRepository.markRunning(runner.manager, progress.runId, owner));
      // [외부 API 수집 -> 변환 -> DB 저장] 한 번에 수행
      const result = await this.collectAndSave(runner, owner, progress);
      // 저장 확정을 진행 상태(progress)에 반영
      Object.assign(progress, logResult('COMMITTED', result));
      // 해당 상태를 로그에 기록
      await this.logService.write({ ...progress, event: 'WORK_FINISHED', status: 'SUCCESS' });
      // 완료 결과 반환
      return { status: 'COMPLETED', value: result };
    } catch (error) {
      errors.push(error);
      // DB에 실제 반영 여부가 불확실한 경우 연결을 폐기. 후속 확인으로 넘김
      if (hasUnknownCommit(error)) {
        await connection.discard(errors);
      // 미커밋 상태로 트랜잭션이 끝난 경우 DB에 기록함
      } else if (progress.commitOutcome === 'UNKNOWN' && !runner.isTransactionActive && !runner.isReleased) {
        try {
          await recordRunWrite(this.runRepository.markNotCommitted(runner.manager, progress.runId, owner));
          Object.assign(progress, logResult('NOT_COMMITTED', null));
        } catch (recordError) { errors.push(recordError); }
      }
      // 접수된 실행이 실패로 끝났음을 로그에 남김
      await this.logService.write({ ...progress, event: 'WORK_FINISHED', status: 'FAILED', failures: describeFailure(error, progress.stage) });
      throw error;
    } finally {
      await this.finishAcceptedRun(execution, errors);
      // 모아 둔 오류가 있으면 호출부로 전달
      throwCollectedErrors(errors);
    }
  }

  /** 정상 실행과 접수 응답 복구가 공유하는 트랜잭션 종료, 실행 기록 확정과 연결 정리 */
  private async finishAcceptedRun({ connection, owner, progress }: AcceptedRun, errors: unknown[]): Promise<void> {
    // 저장 단계에서 끝내지 못한 트랜잭션이 남아 있으면 롤백하고, 불량 연결은 폐기
    await connection.endTransaction(errors);
    // 실행 행의 상태를 마무리하고 수집 잠금을 해제
    try { await this.runsService.finish(progress, owner, connection, errors); }
    catch (error) { errors.push(error); }
    // finish()에서 이미 닫았다면 같은 정리 결과를 기다림
    await connection.close(errors);
  }

  /** 전체 페이지 수집과 검증과 변환을 마친 뒤 정책과 실행 결과를 함께 저장 */
  private async collectAndSave(runner: QueryRunner, owner: IngestionRunOwner, progress: IngestionLogEntry): Promise<PolicyCollectionSaveResult> {
    const { manager } = runner;
    const { runId } = progress;

    const policies = await this.collectAndTransform(manager, owner, progress);

    // 접수 때 잠금을 얻은 DB 연결을 넘겨 정책과 실행 결과를 같은 트랜잭션으로 저장
    progress.stage = 'DATABASE';
    // 외부 호출 동안 소유 세션이나 출처 잠금을 잃었다면 정책 저장 전에 중단
    const current = await this.lockService.getOwner(runner, owner.source);
    if (current.pid !== owner.pid || current.backendStart !== owner.backendStart) {
      throw new IngestionError('LOCK', 'STATE_UNVERIFIED');
    }
    // 트랜잭션 내 여러 작업이 같은 수집 기준 시각을 쓰도록 DB 현재 시각을 먼저 조회
    const [{ collectedAt }] = await runner.query('SELECT clock_timestamp() AS "collectedAt"');
    // 실제 커밋 결과가 돌아오기 전까지는 반영 여부를 UNKNOWN으로 표시
    await recordRunWrite(this.runRepository.markCommitUnknown(manager, runId, owner));
    Object.assign(progress, logResult('UNKNOWN', null));

    return this.collectionWriteService.saveCollection(runner, progress.source, policies, collectedAt,
      // 저장 재시도 횟수와 직전 실패 원인을 로그로 남기는 콜백
      async (attempts, previous) => {
        progress.saveAttempts = attempts;
        await this.logService.write({ ...progress, event: 'SAVE_ATTEMPT',
          failures: previous ? describeFailure(previous, 'DATABASE') : [] });
      },
      // 정책 저장과 같은 트랜잭션 안에서 수집 건수와 완료 시각을 함께 기록해 원자성 유지
      (transaction, result) => recordRunWrite(this.runRepository.saveCommittedResult(transaction, runId, owner, result, collectedAt)),
    );
  }

  /** 출처의 전체 페이지를 검증하고 실행 단계 전환을 기록한 뒤 공통 저장 입력으로 변환 */
  private async collectAndTransform(manager: EntityManager, owner: IngestionRunOwner, progress: IngestionLogEntry): Promise<PolicyCollectionInput[]> {
    // 실행 상태를 API 수집으로 기록하고 출처의 전체 페이지를 검증
    progress.stage = 'API';
    await recordRunWrite(this.runRepository.updateStage(manager, progress.runId, owner, 'API'));

    /** 검증이 끝난 원본의 변환을 시작하기 전에 실행 단계를 기록 */
    const recordTransformationStage = async () => {
      progress.stage = 'TRANSFORMATION';
      await recordRunWrite(this.runRepository.updateStage(manager, progress.runId, owner, 'TRANSFORMATION'));
    };

    switch (progress.source) {
      // 정부24 수집 진행
      case 'gov24': {
        const raw = await this.gov24Client.collectPolicies(async (endpoint, pageNum, attempts, previous) => {
          // 로그 기록
          Object.assign(progress, { endpoint, pageNum, attempts });
          await this.logService.write({ ...progress, event: 'PAGE_ATTEMPT', failures: previous ? [previous] : [] });
        });
        await recordTransformationStage();
        return raw.map(transformGov24CollectionPolicy);
      }
      // 온통청년 수집 진행
      case 'youthcenter': {
        // 페이지 요청 직전에 이번 시도 번호를 기록하고 실패 정보에는 직전 시도 번호를 표시
        const raw = await this.youthCenterClient.collectPolicies(async (pageNum, attempts, previous) => {
          Object.assign(progress, { pageNum, attempts });
          await this.logService.write({ ...progress, event: 'PAGE_ATTEMPT', failures: previous ? [{
            stage: 'API', reason: previous.failure, httpStatus: previous.httpStatus, pageNum, attempts: attempts - 1,
          }] : [] });
        });
        await recordTransformationStage();
        // 온통청년의 지역 자격 조건을 해석할 때 쓸 현행 지역표를 한 번 읽어 모든 정책 변환에 공유
        const regions = new Map((await this.regions.findActive(manager))
          .map((region) => [region.code, { ...region, isActive: true }]));
        return raw.map((policy) => transformYouthCenterCollectionPolicy(policy, regions));
      }
    }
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
    if (isRetryableCollectionConflict(error)) throw error;
    // 작업 시간 초과와 일반 기록 실패를 구분해 실행 상태 단계 오류로 감쌈
    const timedOut = error instanceof IngestionError && error.reason === 'OPERATION_TIMEOUT';
    throw new IngestionError('RUN_STATE', timedOut ? 'OPERATION_TIMEOUT' : 'RECORD_WRITE_FAILED');
  }
}
