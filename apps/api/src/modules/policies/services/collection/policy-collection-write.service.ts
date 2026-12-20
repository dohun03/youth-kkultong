import { Inject, Injectable } from '@nestjs/common';
import type { IngestionRunResult } from '@youth-kkultong/shared';
import { QueryFailedError } from 'typeorm';
import type { EntityManager, QueryRunner } from 'typeorm';
import { ENVIRONMENT } from '../../../../common/environment';
import type { Environment } from '../../../../common/environment';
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

/** 정책 저장 직후, 커밋 전에 같은 트랜잭션으로 실행 결과를 기록할 콜백 함수 타입 */
export type PolicyCollectionBeforeCommit = (
  manager: EntityManager, result: PolicyCollectionSaveResult,
) => Promise<void>;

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

  /** 수집 잠금에 사용한 연결에서 전체 저장을 실행하고 DB 충돌은 한 번 재시도 */
  async saveCollection(
    runner: QueryRunner,
    source: string,
    incoming: readonly PolicyCollectionInput[],
    collectedAt: Date,
    onAttempt?: (attempts: number, previousError?: unknown) => Promise<void>,
    beforeCommit?: PolicyCollectionBeforeCommit,
  ): Promise<PolicyCollectionSaveResult> {
    if (runner.isTransactionActive || runner.isReleased) {
      throw new Error('수집 저장에는 사용 가능한 새 트랜잭션 연결이 필요합니다.');
    }
    let previousConflict: unknown;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await onAttempt?.(attempt, previousConflict);
      } catch {
        // 시도 기록은 진단 전용이므로 원본 예외 없이 경고하고 저장을 계속 진행
        try { process.stderr.write('수집 진단 경고 SAVE_ATTEMPT_LOG_FAILED\n'); } catch { /* 출력 수단 소진 */ }
      }

      try {
        await runner.startTransaction('READ COMMITTED');
        // 먼저 저장한 출처의 커밋을 다음 조회에서 읽도록 전역 잠금을 별도 명령으로 획득
        await acquirePolicyWriteLock(runner, 'COLLECTION');
        const result = await this.writePolicies(runner.manager, source, incoming, collectedAt);
        // 정책 저장에 성공한 뒤 같은 트랜잭션으로 실행 결과를 기록해 두 기록을 함께 확정
        await beforeCommit?.(runner.manager, result);

        // 원본, 누락, 검수 후보와 실행 증거를 한 번에 확정
        try { await runner.commitTransaction(); }
        catch (error) {
          if (isRetryableCollectionConflict(error)) throw error;
          // 커밋 응답을 못 받으면 실제 저장 여부가 불확실하므로 별도 오류로 상위 종료 처리에 전달
          throw new PolicyCollectionCommitError(error);
        }
        return result;
      } catch (error) {
        // 저장이나 커밋 중 실패하면 아직 열려 있는 트랜잭션을 취소한 뒤 재시도 가능 여부 판단
        let rollbackConfirmed = false;
        if (runner.isTransactionActive) {
          try {
            await runner.rollbackTransaction();
            rollbackConfirmed = !runner.isTransactionActive;
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], '수집 저장과 트랜잭션 취소에 모두 실패했습니다.');
          }
        }

        // DB가 취소를 확인한 충돌만 같은 잠금 연결에서 한 번 재시도
        if (attempt === 2 || !isRetryableCollectionConflict(error) || !rollbackConfirmed || runner.isReleased) throw error;
        try { await runner.manager.sql`SELECT 1`; }
        catch (connectionError) {
          throw new AggregateError([error, connectionError], 'DB 연결 확인에 실패해 수집 저장 재시도를 중단했습니다.');
        }
        previousConflict = error;
      }
    }
  }

  /** 기존 원본과 이번 수집분을 비교해 원본, 누락 상태, 검수 후보를 차례로 저장 */
  private async writePolicies(
    manager: EntityManager, source: string, incoming: readonly PolicyCollectionInput[], collectedAt: Date,
  ): Promise<PolicyCollectionSaveResult> {
    // 기존 원본 행에 수정 잠금을 걸고 이번 수집분과 비교해 신규, 변경, 동일, 누락 목록 생성
    const previous = await this.sourcePolicyRepository.findBySourceForUpdate(manager, source);
    const plan = classifyPolicyCollection(source, previous, incoming);
    const resultByExternalId = new Map(plan.collected.map((policy) => [policy.externalId, policy.lastCollectionResult]));

    // 원본 갱신과 누락 처리를 같은 수집 시각의 결과로 저장
    await this.sourcePolicyRepository.upsertCollectedPolicies(manager, incoming.map((policy) => ({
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
    await this.sourcePolicyRepository.updateMissingPolicies(manager, plan.missing);

    // 새로 저장한 원본의 저장 결과를 UUID까지 다시 일괄 조회
    const current = await this.sourcePolicyRepository.findBySourceForUpdate(manager, source);
    const sourceByExternalId = new Map(current.map((policy) => [policy.externalId, policy]));
    const collectedSources = plan.collected.map(({ externalId }) => {
      const original = sourceByExternalId.get(externalId);
      if (!original) throw new Error('저장한 수집 원본을 찾을 수 없습니다.');
      return original;
    });

    await lockCollectionReviewRows(manager, source, collectedSources);
    // 검수 후보 생성 여부를 판단할 공개 정책을 설정된 건수씩 조회한 뒤 기존 대기 후보와 거절 이력 조회
    const publicPolicies: PublicPolicySnapshot[] = [];
    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (let offset = 0; offset < collectedSources.length; offset += batchSize) {
      publicPolicies.push(...await this.policyRepository.findPublicSnapshots(manager, collectedSources.slice(offset, offset + batchSize)));
    }

    const ids = collectedSources.map(({ id }) => id);
    const pending = await this.policyReviewRepository.findPendingReviews(manager, ids);
    const rejected = await this.policyReviewRepository.findRejectedHashes(manager, ids);

    const publicByExternalId = new Map(publicPolicies.map((policy) => [policy.externalId, policy]));
    const pendingBySourceId = new Map(pending.map((review) => [review.sourcePolicyId, review]));
    const rejectedBySourceId = new Map<string, typeof rejected>();
    for (const review of rejected) {
      const history = rejectedBySourceId.get(review.sourcePolicyId) ?? [];
      history.push(review);
      rejectedBySourceId.set(review.sourcePolicyId, history);
    }

    // 원본별로 변경 여부와 검수 이력을 비교해 유지할 후보, 종료할 후보, 새로 만들 후보 결정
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

    // 수집 전후를 비교해 중복 검사를 다시 할 원본 ID만 전달
    const changedIds = selectChangedDuplicateSourceIds(previous, current);
    await refreshDuplicateRelationsV1(manager, changedIds);

    return {
      counts: plan.counts,
      reviewCreatedCount: candidates.length,
      reviewSupersededCount: superseded.length,
    };
  }
}
