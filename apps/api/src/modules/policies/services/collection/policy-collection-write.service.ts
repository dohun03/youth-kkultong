import { Inject, Injectable } from '@nestjs/common';
import type { IngestionRunResult } from '@youth-kkultong/shared';
import { QueryFailedError } from 'typeorm';
import type { EntityManager, QueryRunner } from 'typeorm';
import { ENVIRONMENT } from '../../../../common/environment';
import type { Environment } from '../../../../common/environment';
import type { SourcePolicy } from '../../entities/source-policy.entity';
import type { CollectedPolicyResult } from '../../rules/collection/policy-collection';
import { classifyPolicyCollection } from '../../rules/collection/policy-collection';
import { decidePolicyReview } from '../../rules/reviews/policy-review-decision';
import { selectChangedDuplicateSourceIds, refreshDuplicateRelationsV1 } from '../../repositories/duplicate-relations-v1.repository';
import { acquirePolicyWriteLock, lockCollectionReviewRows } from '../../repositories/policy-write-lock';
import { SourcePolicyRepository } from '../../repositories/source-policy.repository';
import { PolicyRepository } from '../../repositories/policy.repository';
import type { PublicPolicySnapshot } from '../../repositories/policy.repository';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';
import type { SupersededReviewInput } from '../../repositories/policy-review.repository';
import { PolicyReviewsWriteService } from '../reviews/policy-reviews-write.service';
import type { ReviewCandidateInput } from '../reviews/policy-reviews-write.service';
import type { PolicyCollectionInput } from '../../types/policy-write.types';

/** 한 번의 정상 전체 수집에서 DB에 확정된 판정과 검수 건수 */
export type PolicyCollectionSaveResult = IngestionRunResult;

/** PostgreSQL이 해당 트랜잭션의 취소를 확정한 충돌만 한 번 재시도 */
export function isRetryableCollectionConflict(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const code = error.driverError.code;
  return code === '40P01' || code === '40001';
}

const MAX_SAVE_ATTEMPTS = 2;

/** 같은 출처의 전체 수집분과 저장 단계에서 실행 모듈에 전달할 작업 */
interface CollectionSaveInput {
  source: string;
  policies: readonly PolicyCollectionInput[];
  collectedAt: Date;
  /** 진단 전용으로 실패해도 저장을 계속 진행 */
  onSaveAttempt?: (attempt: number, previousError?: unknown) => Promise<void>;
  /** 정책과 같은 트랜잭션에서 수집 실행 기록에 저장 결과와 수집 시각을 기록 */
  saveRunResult?: (manager: EntityManager, result: PolicyCollectionSaveResult) => Promise<void>;
}

type ResultsByExternalId = ReadonlyMap<string, CollectedPolicyResult['lastCollectionResult']>;

/** COMMIT 응답을 확인하지 못해 실제 DB 확정 여부를 알 수 없는 오류 */
export class PolicyCollectionCommitError extends Error {
  constructor(cause: unknown) {
    super('수집 저장의 COMMIT 결과를 확인할 수 없습니다.', { cause });
    this.name = 'PolicyCollectionCommitError';
  }
}

/** 수집 원본과 누락 정보, 검수 후보를 한 트랜잭션으로 저장 */
@Injectable()
export class PolicyCollectionWriteService {
  constructor(
    @Inject(SourcePolicyRepository) private readonly sourcePolicyRepository: SourcePolicyRepository,
    @Inject(PolicyRepository) private readonly policyRepository: PolicyRepository,
    @Inject(PolicyReviewRepository) private readonly policyReviewRepository: PolicyReviewRepository,
    @Inject(PolicyReviewsWriteService) private readonly reviewsWriteService: PolicyReviewsWriteService,
    @Inject(ENVIRONMENT) private readonly environment: Environment,
  ) {}

  /** 수집 저장의 전역 잠금과 트랜잭션을 관리하고 롤백이 확인된 충돌만 한 번 재시도 */
  async runCollectionTransaction(runner: QueryRunner, input: CollectionSaveInput): Promise<PolicyCollectionSaveResult> {
    if (runner.isTransactionActive || runner.isReleased) {
      throw new Error('수집 저장에는 사용 가능한 새 트랜잭션 연결이 필요합니다.');
    }
    let previousConflict: unknown;
    for (let attempt = 1; ; attempt += 1) {
      // 저장 시도 로그가 실패해도 정책 저장은 계속 진행
      try {
        await input.onSaveAttempt?.(attempt, previousConflict);
      } catch {
        try { process.stderr.write('수집 진단 경고 SAVE_ATTEMPT_LOG_FAILED\n'); } catch { /* 출력 수단 소진 */ }
      }

      try {
        // 트랜잭션 시작: 커밋된 데이터만 읽음
        await runner.startTransaction('READ COMMITTED');
        // 공통 저장 잠금 획득: 다른 수집이나 검수가 먼저 저장 중이면 공통 저장 잠금을 최대 60초 대기하고 시간 초과 시 저장 실패
        await acquirePolicyWriteLock(runner, 'COLLECTION');
        // DB에 실제 반영: 원본/검수/중복 갱신
        const result = await this.applyPolicyChanges(runner.manager, input);
        // 저장 완료 후 기록: ingestion_runs 테이블에 (COMMITTED, 처리 건수, 수집 시각)을 기록. 실패 시 정책 변경도 함께 롤백
        await input.saveRunResult?.(runner.manager, result);
        // 최종 커밋 진행: 공통 저장 잠금, 행 잠금을 자동 해제
        await this.commitCollection(runner);

        return result;
      } catch (error) {
        await this.rollbackForRetry(runner, error, attempt);
        previousConflict = error;
      }
    }
  }

  /** 수집 전후를 비교해 원본과 누락 상태, 검수 후보, 중복 관계를 순서대로 갱신 */
  private async applyPolicyChanges(manager: EntityManager, input: CollectionSaveInput): Promise<PolicyCollectionSaveResult> {
    const { source, policies, collectedAt } = input;

    // 이 출처의 기존 원본과 이번 수집분을 비교해 (신규, 변경, 동일, 누락)으로 분류
    const previousPolicies = await this.sourcePolicyRepository.findBySourceForUpdate(manager, source);
    const classification = classifyPolicyCollection(source, previousPolicies, policies);
    // 이번에 받은 정책의 외부 ID별 판정만 모아 원본 저장과 검수에 사용
    const resultByExternalId = new Map(classification.collected.map((row) => [row.externalId, row.lastCollectionResult]));

    // 원본 갱신: 출처와 외부 ID가 같은 원본은 갱신하고 처음 받은 원본은 추가하며, 둘 다 누락 횟수를 0으로 초기화
    await this.sourcePolicyRepository.upsertCollectedPolicies(manager, policies.map((policy) => ({
      source: policy.source,
      externalId: policy.externalId,
      title: policy.title,
      rawJson: policy.rawJson,
      contentHash: policy.contentHash,
      viewCount: policy.viewCount,
      categories: policy.categories,
      normalizedTitle: policy.normalizedTitle,
      lastCollectionResult: resultByExternalId.get(policy.externalId)!,
    })), collectedAt);
    // 누락된 기존 원본은 누락 표시 및 누락 횟수 갱신
    await this.sourcePolicyRepository.updateMissingPolicies(manager, classification.missing);

    // 갱신한 원본 다시 조회: DB가 부여한 ID와 갱신된 누락 상태를 확인
    const currentPolicies = await this.sourcePolicyRepository.findBySourceForUpdate(manager, source);

    // 검수 후보 갱신: 이번에 받은 원본을 공개본, 검수 이력과 비교 후 갱신
    const reviewCounts = await this.updateReviewCandidates(manager, source, currentPolicies, resultByExternalId);

    // 중복 탐지 및 갱신: 저장 전후를 비교해 신규 원본과 누락 여부나 중복 판단 근거가 바뀐 원본만 중복 재검사
    const changedIds = selectChangedDuplicateSourceIds(previousPolicies, currentPolicies);
    await refreshDuplicateRelationsV1(manager, changedIds);

    return { counts: classification.counts, ...reviewCounts };
  }

  /** 실제로 받은 원본만 검수하고 누락된 원본의 대기 후보는 그대로 유지 */
  private async updateReviewCandidates(
    manager: EntityManager,
    source: string,
    currentPolicies: SourcePolicy[],
    resultByExternalId: ResultsByExternalId,
  ) {
    const currentByExternalId = new Map(currentPolicies.map((row) => [row.externalId, row]));
    const collectedSources: SourcePolicy[] = [];
    // 이번 응답에 있던 외부 ID로만 원본을 찾아 누락된 정책의 대기 후보는 그대로 유지
    for (const externalId of resultByExternalId.keys()) {
      const original = currentByExternalId.get(externalId);
      if (!original) throw new Error('저장한 수집 원본을 찾을 수 없습니다.');
      collectedSources.push(original);
    }

    await lockCollectionReviewRows(manager, source, collectedSources);
    const { publicByExternalId, pendingBySourceId, rejectedBySourceId } =
      await this.loadReviewHistory(manager, collectedSources);

    // 최신 원본을 공개본, 검수 대기 후보, 거절했던 내용과 비교해 후보 유지, 종료, 생성 여부를 결정
    const superseded: SupersededReviewInput[] = [];
    const candidates: ReviewCandidateInput[] = [];
    for (const original of collectedSources) {
      const publicPolicy = publicByExternalId.get(original.externalId) ?? null;
      const decision = decidePolicyReview({
        sourcePolicy: original, publicPolicy,
        collectionResult: resultByExternalId.get(original.externalId)!,
        pendingReview: pendingBySourceId.get(original.id) ?? null,
        rejectedHashes: rejectedBySourceId.get(original.id) ?? []
      });
      if (decision.action === 'KEEP') continue;
      if (decision.superseded) superseded.push(decision.superseded);
      if (decision.action === 'CREATE') candidates.push({ sourcePolicy: original, basePolicy: publicPolicy });
    }

    // 새 원본으로 대체된 대기 후보를 종료 처리하고, 새로 검수가 필요한 원본의 후보 저장
    await this.reviewsWriteService.saveReviewChanges(manager, superseded, candidates, new Date());

    return { reviewCreatedCount: candidates.length, reviewSupersededCount: superseded.length };
  }

  /** 공개본을 묶음으로 조회하고 검수 대기 및 거절 이력을 원본별로 정리 */
  private async loadReviewHistory(manager: EntityManager, originals: SourcePolicy[]) {
    const publicPolicies: PublicPolicySnapshot[] = [];
    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (let offset = 0; offset < originals.length; offset += batchSize) {
      const batch = originals.slice(offset, offset + batchSize);
      publicPolicies.push(...await this.policyRepository.findPublicSnapshots(manager, batch));
    }

    const sourceIds = originals.map(({ id }) => id);
    const pending = await this.policyReviewRepository.findPendingReviews(manager, sourceIds);
    const rejected = await this.policyReviewRepository.findRejectedHashes(manager, sourceIds);
    const rejectedBySourceId = new Map<string, typeof rejected>();
    for (const review of rejected) {
      const history = rejectedBySourceId.get(review.sourcePolicyId) ?? [];
      history.push(review);
      rejectedBySourceId.set(review.sourcePolicyId, history);
    }

    return {
      publicByExternalId: new Map(publicPolicies.map((policy) => [policy.externalId, policy])),
      pendingBySourceId: new Map(pending.map((review) => [review.sourcePolicyId, review])),
      rejectedBySourceId,
    };
  }

  /** DB가 취소를 확정한 충돌과 실제 반영 여부를 모르는 커밋 오류를 구분 */
  private async commitCollection(runner: QueryRunner) {
    try {
      await runner.commitTransaction();
    } catch (error) {
      if (isRetryableCollectionConflict(error)) throw error;
      throw new PolicyCollectionCommitError(error);
    }
  }

  /** 열려 있는 트랜잭션을 취소하고 안전하게 재시도할 수 있을 때만 반환 */
  private async rollbackForRetry(runner: QueryRunner, error: unknown, attempt: number) {
    if (!runner.isTransactionActive) throw error;
    try {
      await runner.rollbackTransaction();
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], '수집 저장과 트랜잭션 취소에 모두 실패했습니다.');
    }

    // 롤백을 확인한 DB 충돌만 원래 세션에서 한 번 더 시도
    if (runner.isTransactionActive || runner.isReleased || attempt >= MAX_SAVE_ATTEMPTS
      || !isRetryableCollectionConflict(error)) throw error;
    try {
      await runner.manager.sql`SELECT 1`;
    } catch (connectionError) {
      throw new AggregateError([error, connectionError], 'DB 연결 확인에 실패해 수집 저장 재시도를 중단했습니다.');
    }
  }
}
