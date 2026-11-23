import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';
import { PolicyCollectionCommitError, PolicyCollectionWriteService } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionSaveResult } from '../../policies/services/collection/policy-collection-write.service';
import type { PolicyWriteInput } from '../../policies/types/policy-write.types';
import { IngestionLockError, IngestionLockService } from './ingestion-lock.service';
import type { IngestionLockResult } from './ingestion-lock.service';
import { IngestionRunsService, IngestionRunFinishError, IngestionRunRecoveryError } from './ingestion-runs.service';
import { IngestionRunRepository } from '../repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import type { IngestionRunTrigger } from '@youth-kkultong/shared';
import { IngestionLogError, IngestionLogService } from './ingestion-log.service';
import type { IngestionFailure, IngestionLogEntry, IngestionStage } from './ingestion-log.service';
import { YouthCenterClient, YouthCenterPageError, YouthCenterRequestError } from '../youth-center/youth-center.client';
import type { YouthCenterAttemptObserver } from '../youth-center/youth-center.client';
import { YouthCenterResponseValidationError } from '../youth-center/youth-center-response.schema';
import { YouthCenterPageValidationError } from '../youth-center/youth-center-page.validation';
import { transformYouthCenterPolicy, YouthCenterPolicyTransformError } from '../youth-center/youth-center-policy.transform';
import { createYouthCenterPolicyContentHash, YouthCenterPolicyHashError } from '../youth-center/youth-center-policy.hash';
import type { YouthCenterRawPolicy } from '../youth-center/youth-center-response.schema';

/** 전체 수집의 총 건수 변화·누락·중복을 구분해 전달한다. */
export class YouthCenterCollectionValidationError extends Error {
  /** 검증 실패 단계 */
  readonly stage = 'COLLECTION_VALIDATION';

  constructor(
    readonly reason: 'TOTAL_COUNT_CHANGED' | 'TOTAL_COUNT_MISMATCH' | 'PAGE_MISSING' | 'PAGE_COUNT_MISMATCH' | 'DUPLICATE_POLICY_ID',
    readonly details: { expected?: number; actual?: number; policyId?: string },
    readonly pageNum?: number,
    readonly attempts?: number,
  ) {
    super(`온통청년 전체 수집 검증에 실패했습니다 (${reason}).`);
    this.name = 'YouthCenterCollectionValidationError';
  }
}

/** 반환 직전에 전체 페이지 누락·정책 총합·ID 중복을 다시 검사한다. */
export function validateYouthCenterCollection(
  policies: readonly YouthCenterRawPolicy[],
  totalCount: number,
  totalPages: number,
  receivedPages: ReadonlySet<number>,
): void {
  // 첫 페이지부터 마지막 페이지까지 누락 여부 확인
  for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
    if (!receivedPages.has(pageNum)) {
      throw new YouthCenterCollectionValidationError('PAGE_MISSING', {}, pageNum);
    }
  }
  if (receivedPages.size !== totalPages) {
    throw new YouthCenterCollectionValidationError('PAGE_COUNT_MISMATCH', {
      expected: totalPages, actual: receivedPages.size,
    });
  }

  // 첫 응답의 총 건수와 최종 수집 건수 비교
  if (policies.length !== totalCount) {
    throw new YouthCenterCollectionValidationError('TOTAL_COUNT_MISMATCH', {
      expected: totalCount, actual: policies.length,
    });
  }

  // 최종 정책 배열 자체의 ID 중복 재검증
  const finalIds = new Set<string>();
  for (const policy of policies) {
    if (finalIds.has(policy.plcyNo)) {
      throw new YouthCenterCollectionValidationError('DUPLICATE_POLICY_ID', { policyId: policy.plcyNo });
    }
    finalIds.add(policy.plcyNo);
  }
}

/** 수집·검증·변환·저장을 실행하고 결과 기록과 잠금 정리를 연결 */
@Injectable()
export class IngestionService {
  constructor(
    @Inject(YouthCenterClient) private readonly youthCenterClient: YouthCenterClient,
    @Inject(IngestionLockService) private readonly lockService: IngestionLockService,
    @Inject(PolicyCollectionWriteService) private readonly writeService: PolicyCollectionWriteService,
    @Inject(IngestionLogService) private readonly logService: IngestionLogService,
    @Inject(IngestionRunsService) private readonly runs: IngestionRunsService,
    @Inject(IngestionRunRepository) private readonly records: IngestionRunRepository,
  ) {}

  /** 자동 수집과 CLI가 공유하는 잠금 획득부터 수집 결과 기록까지 실행 */
  async importPolicies(trigger: Extract<IngestionRunTrigger, 'CLI' | 'CRON'> = 'CLI'): Promise<IngestionLockResult<PolicyCollectionSaveResult>> {
    // 상태, 에러, 결과를 담을 변수 선언
    const state: IngestionLogEntry = {
      runId: randomUUID(),
      event: 'RUN_STARTED',
      stage: 'LOCK',
      status: 'RUNNING',
      counts: { NEW: 0, CHANGED: 0, UNCHANGED: 0 },
      saveAttempts: 0,
      saved: false,
      missingCount: 0, reviewCreatedCount: 0, reviewSupersededCount: 0, publicViewUpdatedCount: 0,
      commitOutcome: 'NOT_COMMITTED',
    };
    const errors: unknown[] = [];
    let owner: IngestionRunOwner | undefined;
    let accepted = false;
    let finished = false;
    let result: IngestionLockResult<PolicyCollectionSaveResult> = { status: 'ALREADY_RUNNING' };

    /** 실행 중 파일 로그의 대기 상한을 적용하고 대체 기록 성공에도 오류 원인 전달 */
    const writeLog = async (entry: IngestionLogEntry): Promise<void> => {
      let failure: IngestionLogError | undefined;
      await this.logService.write(entry, {
        onFailure: (reason) => { failure = new IngestionLogError(reason); }
      });
      if (failure) throw failure;
    };

    /** 실행 기록 오류를 원본 DB 메시지와 분리해 안전한 단계와 코드로 전달 */
    const record = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        // 정책 저장 내부의 기존 충돌 재시도가 SQLSTATE를 그대로 판단할 수 있게 전달
        if (error instanceof QueryFailedError && ['40P01', '40001'].includes(error.driverError.code)) throw error;
        throw new IngestionRunFinishError(error instanceof IngestionLockError && error.reason === 'OPERATION_TIMEOUT'
          ? 'OPERATION_TIMEOUT' : 'RECORD_WRITE_FAILED');
      }
    };

    // 작업 시작
    try {
      // 수집 락 획득 후 작업 실행
      result = await this.lockService.runWithLock(async (runner) => {
        try {
          state.stage = 'API';
          // DB(ingestion_runs)에 이번 실행 단계를 "API"로 기록
          await record(() =>
            this.records.updateStage(runner.manager, state.runId, owner!, 'API')
          );
          // 정책 수집
          const raw = await this.collectPolicies(async (pageNum, attempts, previousFailure) => {
            state.pageNum = pageNum;
            state.attempts = attempts;
            await writeLog({
              ...state, event: 'PAGE_ATTEMPT', failures: previousFailure ? [{
                stage: 'API', reason: previousFailure.failure, httpStatus: previousFailure.httpStatus, pageNum, attempts: attempts - 1,
              }] : [],
            });
          });
          // DB(ingestion_runs)에 이번 실행 단계를 "TRANSFORMATION"로 기록
          await record(() =>
            this.records.updateStage(runner.manager, state.runId, owner!, 'TRANSFORMATION')
          );
          // 검증된 원본만 변환 후 해시 계산과 함께 policies 배열에 저장
          const policies: PolicyWriteInput[] = [];
          for (const policy of raw) {
            state.stage = 'TRANSFORMATION';
            const transformed = transformYouthCenterPolicy(policy);
            state.stage = 'HASH';
            policies.push({ ...transformed, contentHash: createYouthCenterPolicyContentHash(policy) });
          }
          // 전체 검증과 변환이 끝난 시각을 모든 원본의 실제 수집 시각으로 사용
          const [{ collectedAt }]: { collectedAt: Date }[] = await runner.query('SELECT clock_timestamp() AS "collectedAt"');
          state.stage = 'DATABASE';
          // 저장 직전 DB(ingestion_runs)에 커밋 결과를 UNKNOWN으로 기록
          await record(() =>
            this.records.markCommitUnknown(runner.manager, state.runId, owner!)
          );
          state.commitOutcome = 'UNKNOWN';
          state.saved = null;
          // DB에 수집한 정책들을 저장 및 기록
          const saved = await this.writeService.saveCollection(
            runner,
            'youthcenter',
            policies,
            collectedAt,
            async (attempts, previousError) => {
              state.saveAttempts = attempts;
              // 로그 기록
              await writeLog({
                ...state, event: 'SAVE_ATTEMPT', failures: previousError ? this.describeFailure(previousError, 'DATABASE') : [],
              });
              // DB(ingestion_runs)에 커밋 상태를 "COMMITTED", 결과, 수집 시각 등을 갱신
            }, (manager, saved) => record(() =>
              this.records.saveCommittedResult(manager, state.runId, owner!, saved, collectedAt)
            )
          );
          // DB가 확정한 건수만 기록하고 수집 반영과 공개 승인을 구분
          const { NEW, CHANGED, UNCHANGED, MISSING } = saved.counts;
          state.counts = { NEW, CHANGED, UNCHANGED };
          state.missingCount = MISSING;
          state.reviewCreatedCount = saved.reviewCreatedCount;
          state.reviewSupersededCount = saved.reviewSupersededCount;
          state.publicViewUpdatedCount = saved.publicViewUpdatedCount;
          state.saved = true;
          state.commitOutcome = 'COMMITTED';
          // 저장 결과를 기록
          await writeLog({ ...state, event: 'WORK_FINISHED', status: 'SUCCESS' });
          return saved;
        } catch (error) {
          // COMMIT 응답 유실은 실제 반영 건수를 알 수 없으므로 저장 상태와 건수를 NULL로 기록
          if (this.hasUnknownCommit(error)) {
            state.saved = null;
            state.commitOutcome = 'UNKNOWN';
            state.counts = null;
            state.missingCount = null;
            state.reviewCreatedCount = null;
            state.reviewSupersededCount = null;
            state.publicViewUpdatedCount = null;
          }
          // 일반 오류는 정상 롤백이 확인된 경우에만 미반영으로 변경
          if (!this.hasUnknownCommit(error) && state.stage === 'DATABASE' && state.commitOutcome === 'UNKNOWN' && !runner.isTransactionActive && !runner.isReleased) {
            try {
              await record(() => this.records.markNotCommitted(runner.manager, state.runId, owner!));
              state.commitOutcome = 'NOT_COMMITTED';
              state.saved = false;
            } catch (recordError) { errors.push(recordError); }
          }
          try {
            await writeLog({ ...state, event: 'WORK_FINISHED', status: 'FAILED', failures: this.describeFailure(error, state.stage) });
          } catch (logError) {
            throw new AggregateError([error, logError], '정책 수집과 실패 기록에 모두 실패했습니다.');
          }
          throw error;
        }
      }, {
        shouldDiscard: (error) => this.hasUnknownCommit(error),
        onAcquired: async (runner, session) => {
          owner = session;
          state.stage = 'RUN_STATE';
          await this.runs.recoverWhileLocked(runner);
          const run = await record(() => this.records.createAccepted(runner.manager, {
            trigger, requestId: null, requestedBy: null, owner: session,
          }));
          state.runId = run.id;
          accepted = true;
          await writeLog(state);
          await record(() => this.records.markRunning(runner.manager, state.runId, session));
        },
        finish: async (cleanup, lockErrors) => {
          if (!accepted || !owner) { await cleanup(); return; }
          // 잠금 서비스가 불량 연결을 먼저 폐기한 뒤 새 연결에서 COMMIT 증거 조회
          if (state.commitOutcome === 'UNKNOWN') {
            try {
              const observed = await this.runs.readEvidence(state.runId);
              if (observed?.commitOutcome === 'COMMITTED' && observed.result) {
                const saved = observed.result;
                state.commitOutcome = 'COMMITTED'; state.saved = true;
                state.counts = { NEW: saved.counts.NEW, CHANGED: saved.counts.CHANGED, UNCHANGED: saved.counts.UNCHANGED };
                state.missingCount = saved.counts.MISSING;
                state.reviewCreatedCount = saved.reviewCreatedCount;
                state.reviewSupersededCount = saved.reviewSupersededCount;
                state.publicViewUpdatedCount = saved.publicViewUpdatedCount;
              }
            } catch (readError) { errors.push(readError); }
          }
          finished = true;
          await this.runs.finish(state.runId, owner, {
            ...state, failures: errors.flatMap((error) => this.describeFailure(error, state.stage)),
          }, cleanup, lockErrors, (error) => this.describeFailure(error, state.stage));
        },
      });
    } catch (error) {
      errors.push(error);
    } finally {
      // runWithLock의 잠금·연결을 정리한 뒤 최종 기록
      const failures = errors.flatMap((error) => this.describeFailure(error, state.stage));
      try {
        if (!finished) await writeLog({
          ...state, event: 'RUN_FINISHED', failures,
          stage: failures[0]?.stage ?? (result.status === 'COMPLETED' ? 'COMPLETE' : 'LOCK'),
          status: errors.length > 0 ? 'FAILED' : result.status === 'COMPLETED' ? 'SUCCESS' : 'ALREADY_RUNNING',
        });
      } catch (logError) {
        errors.push(logError);
      }
    }
    // 작업 오류와 로그 오류가 함께 발생해도 어느 한쪽을 덮어쓰지 않음
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, '수집 실행 또는 최종 결과 기록에 실패했습니다.');
    return result;
  }

  /** 취소 오류와 함께 전달된 COMMIT 결과 불명도 찾아 기록 상태를 구분 */
  private hasUnknownCommit(error: unknown): boolean {
    return error instanceof PolicyCollectionCommitError
      || (error instanceof AggregateError && error.errors.some((item: unknown) => this.hasUnknownCommit(item)));
  }

  /** 오류 메시지·SQL·원본 대신 정해진 실패 코드와 위치만 추출 */
  private describeFailure(error: unknown, stage: IngestionStage): IngestionFailure[] {
    if (error instanceof AggregateError) return error.errors.flatMap((item: unknown) => this.describeFailure(item, stage));
    if (error instanceof IngestionRunFinishError || error instanceof IngestionRunRecoveryError) return [{ stage: error.stage, reason: error.reason }];
    if (error instanceof IngestionLogError) return [{ stage: 'LOG', reason: error.reason }];
    if (error instanceof IngestionLockError) return [{ stage: error.stage, reason: error.reason }];
    if (error instanceof PolicyCollectionCommitError) return [{ stage: 'DATABASE', reason: 'COMMIT_OUTCOME_UNKNOWN' }];
    if (error instanceof YouthCenterPageError) return [{
      stage: 'API', reason: `${error.reason}_${error.failure}`, pageNum: error.pageNum, attempts: error.attempts, httpStatus: error.httpStatus,
    }];
    if (error instanceof YouthCenterRequestError) return [{ stage: 'API', reason: error.kind, pageNum: error.pageNum }];
    if (error instanceof YouthCenterResponseValidationError) return [{
      stage: 'PAGE_VALIDATION', reason: 'INVALID_RESPONSE', fields: error.fields, pageNum: error.pageNum, attempts: error.attempts,
    }];
    if (error instanceof YouthCenterPageValidationError) return [{
      stage: 'PAGE_VALIDATION', reason: error.reason, fields: [error.field], policyId: error.details.policyId,
      pageNum: error.pageNum, attempts: error.attempts,
    }];
    if (error instanceof YouthCenterCollectionValidationError) return [{
      stage: 'COLLECTION_VALIDATION', reason: error.reason, policyId: error.details.policyId, pageNum: error.pageNum, attempts: error.attempts,
    }];
    if (error instanceof YouthCenterPolicyTransformError || error instanceof YouthCenterPolicyHashError) return [{
      stage: error.stage, reason: error.reason, policyId: error.policyId, fields: [error.field],
    }];
    if (error instanceof QueryFailedError) {
      const code = 'code' in error.driverError && typeof error.driverError.code === 'string' && /^[0-9A-Z]{5}$/.test(error.driverError.code)
        ? error.driverError.code : undefined;
      return [{ stage: 'DATABASE', reason: 'QUERY_FAILED', code }];
    }
    return [{ stage, reason: 'UNEXPECTED_ERROR' }];
  }

  /** 온통청년 수집 작업 */
  async collectPolicies(onAttempt?: YouthCenterAttemptObserver): Promise<YouthCenterRawPolicy[]> {
    // 첫 페이지에서 실제 총 건수와 페이지 크기 확보
    const seenIds = new Set<string>();
    const firstPage = await this.youthCenterClient.fetchPageWithRetry(1, seenIds, onAttempt);
    const { totCount, pageSize } = firstPage.body.result.pagging;
    // 총 0건이어도 이미 요청한 첫 페이지는 검증 대상에 포함한다.
    const totalPages = Math.max(1, Math.ceil(totCount / pageSize));
    const receivedPages = new Set([firstPage.body.result.pagging.pageNum]);
    const policies = [...firstPage.body.result.youthPolicyList];

    // 같은 작업의 ID 집합을 전달하며 남은 페이지 순차 수집
    for (let pageNum = 2; pageNum <= totalPages; pageNum += 1) {
      const page = await this.youthCenterClient.fetchPageWithRetry(pageNum, seenIds, onAttempt);
      const { pagging, youthPolicyList } = page.body.result;
      if (pagging.totCount !== totCount) {
        throw new YouthCenterCollectionValidationError('TOTAL_COUNT_CHANGED', {
          expected: totCount, actual: pagging.totCount,
        }, pageNum, page.attempts);
      }
      receivedPages.add(pagging.pageNum);
      for (const policy of youthPolicyList) policies.push(policy);
    }

    // 최종 검증을 모두 통과한 결과만 다음 처리로 전달
    validateYouthCenterCollection(policies, totCount, totalPages, receivedPages);
    return policies;
  }
}
