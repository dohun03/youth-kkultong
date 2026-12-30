import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ReviewActionRequest, ReviewActionResponse } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import { RegionRepository } from '../../../meta/repositories/region.repository';
import { DuplicateReviewRepository } from '../../repositories/duplicate-review.repository';
import { summarizePairs } from '../duplicates/duplicate-read.service';
import { isUnresolved } from '../../rules/duplicates/duplicate-display-state';
import { transformReviewSnapshot } from '../../rules/reviews/review-snapshot';
import { validateCategoriesV1 } from '../../../ingestion/normalization/policy-common-v1';
import { getPolicyReviewConflict } from '../../rules/reviews/policy-review-eligibility';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';
import { runAdminWriteTransaction } from '../admin-write-transaction';
import type { AdminWriteOptions } from '../../types/admin-write.types';
import { PolicyRepository } from '../../repositories/policy.repository';

/** 잠금 후 검수 조건과 스냅샷을 확인하고 공개 저장 및 승인 기록을 함께 확정 */
@Injectable()
export class PolicyReviewApprovalService {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(PolicyReviewRepository) private readonly reviews: PolicyReviewRepository,
    @Inject(PolicyRepository) private readonly policies: PolicyRepository,
    @Inject(DuplicateReviewRepository) private readonly duplicates = new DuplicateReviewRepository(),
    @Inject(RegionRepository) private readonly regions = new RegionRepository(),
  ) {}

  /** 화면의 두 해시로 대기 후보를 승인. 승인 확정된 공개 UUID와 처리 시각 반환 */
  async approve(
    id: string,
    request: ReviewActionRequest,
    reviewedBy: string,
    options?: AdminWriteOptions,
  ): Promise<ReviewActionResponse> {
    if (request.confirmYouthRelevance !== true) throw new BadRequestException('청년 관련성을 확인해 주세요.');
    return runAdminWriteTransaction(this.dataSource, async ({ manager, markWriteStarted }) => {
      // 리뷰, 원본, 공개본 잠금 및 조회
      const context = await this.reviews.findReviewForUpdate(manager, id);
      if (!context) throw new NotFoundException({ code: 'REVIEW_NOT_FOUND' });

      // 승인/거절 가능 여부 판단
      const conflict = getPolicyReviewConflict(context, request);
      if (conflict) throw new ConflictException({ code: conflict });

      const { review, sourcePolicy } = context;

      const pairs = await this.duplicates.reviewPairs(manager, [sourcePolicy.id], true);
      const group = sourcePolicy.duplicateGroupId
        ? await this.reviews.lockGroup(manager, sourcePolicy.duplicateGroupId) : null;
      const relations = await summarizePairs(manager, this.duplicates, pairs);
      if (relations.some(({ state }) => isUnresolved(state))) {
        throw new ConflictException({ code: 'UNRESOLVED_DUPLICATES' });
      }

      // 수집 때와 같은 변환을 적용하고 원문 자체가 손상된 경우 공개를 중단
      const active = sourcePolicy.source === 'youthcenter' ? await this.regions.findActive(manager) : [];
      const regions = new Map(active.map((region) => [region.code, { ...region, isActive: true }]));
      const policy = transformReviewSnapshot(sourcePolicy, review.rawSnapshot, regions);
      if (policy.contentHash !== review.contentHash) throw new Error('검수 스냅샷의 내용과 해시가 일치하지 않습니다.');
      if (review.kind === 'CHANGED' && (!review.baseRawSnapshot || review.contentHash === review.baseContentHash
        || transformReviewSnapshot(sourcePolicy, review.baseRawSnapshot, regions).contentHash !== review.baseContentHash)) {
        throw new Error('검수 기준본의 내용과 해시가 일치하지 않습니다.');
      }
      validateCategoriesV1(policy.categories);

      // 승인할 정책을 공개 테이블에 갱신
      // (본문, raw_json은 리뷰의 스냅샷을 저장. 조회수는 검수 대상이 아니라 최신 원본값 사용 )
      markWriteStarted();
      const policyId = await this.policies.saveApprovedPolicy(
        manager,
        { ...policy, contentHash: review.contentHash, viewCount: sourcePolicy.viewCount },
        review.basePolicyId
      );
      // 같은 대표라도 관리자가 지정한 버전이 대체됐으면 기존 목록을 유지
      if (group && group.representativeSourcePolicyId === sourcePolicy.id
        && group.pendingRepresentativeContentHash === review.contentHash) {
        await this.reviews.publishRepresentative(manager, group, context.members);
      } else if (group && !context.publicPolicy && !sourcePolicy.duplicateHidden) {
        await this.reviews.hideNewMember(manager, sourcePolicy.id);
      }
      // 대기 상태의 후보 -> 승인 상태로 갱신
      const closedAt = new Date();
      await this.reviews.approvePendingReview(manager, review.id, reviewedBy, closedAt);

      // 이 콜백이 끝난 뒤 COMMIT에 성공해야 호출자에게 응답이 전달됨
      return { id: review.id, status: 'APPROVED', policyId, closedAt: closedAt.toISOString() };
    }, options);
  }
}
