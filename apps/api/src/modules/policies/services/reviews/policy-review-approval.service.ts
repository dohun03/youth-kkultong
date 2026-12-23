import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ReviewActionRequest, ReviewActionResponse } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import { createYouthCenterPolicyContentHash } from '../../../ingestion/sources/youth-center/youth-center-policy.hash';
import { transformYouthCenterPolicy } from '../../../ingestion/sources/youth-center/youth-center-policy.transform';
import { getPolicyReviewConflict } from '../../rules/reviews/policy-review-eligibility';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';
import { runReviewTransaction } from './policy-review-transaction';
import type { ReviewExecutionOptions } from '../../types/policy-review-execution.types';
import { PolicyRepository } from '../../repositories/policy.repository';

/** 잠금 후 검수 조건과 스냅샷을 확인하고 공개 저장 및 승인 기록을 함께 확정 */
@Injectable()
export class PolicyReviewApprovalService {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(PolicyReviewRepository) private readonly reviews: PolicyReviewRepository,
    @Inject(PolicyRepository) private readonly policies: PolicyRepository,
  ) {}

  /** 화면의 두 해시로 대기 후보를 승인. 승인 확정된 공개 UUID와 처리 시각 반환 */
  async approve(
    id: string,
    request: ReviewActionRequest,
    reviewedBy: string,
    options?: ReviewExecutionOptions,
  ): Promise<ReviewActionResponse> {
    return runReviewTransaction(this.dataSource, async ({ manager, markWriteStarted }) => {
      // 리뷰, 원본, 공개본 잠금 및 조회
      const context = await this.reviews.findReviewForUpdate(manager, id);
      if (!context) throw new NotFoundException({ code: 'REVIEW_NOT_FOUND' });

      // 승인/거절 가능 여부 판단
      const conflict = getPolicyReviewConflict(context, request);
      if (conflict) throw new ConflictException({ code: conflict });

      const { review, sourcePolicy } = context;

      // 저장된 리뷰의 스냅샷 구조, 해시를 한 번 더 검증
      const raw = review.rawSnapshot;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || typeof raw.plcyNo !== 'string' || typeof raw.plcyNm !== 'string') {
        throw new Error('승인할 검수 스냅샷의 원본 정책 형식이 올바르지 않습니다.');
      }
      const snapshot = { ...raw, plcyNo: raw.plcyNo, plcyNm: raw.plcyNm };
      if (createYouthCenterPolicyContentHash(snapshot) !== review.contentHash) {
        throw new Error('승인할 검수 스냅샷의 내용과 해시가 일치하지 않습니다.');
      }

      // 검수 당시 스냅샷을 정책 자료로 변환 -> 잠근 원본 vs 정책 식별자가 같은지 확인
      const policy = transformYouthCenterPolicy(snapshot);
      if (policy.source !== sourcePolicy.source || policy.externalId !== sourcePolicy.externalId) {
        throw new Error('승인할 검수 스냅샷과 원본의 출처 또는 외부 ID가 다릅니다.');
      }

      // 승인할 정책을 공개 테이블에 갱신
      // (본문, raw_json은 리뷰의 스냅샷을 저장. 조회수는 검수 대상이 아니라 최신 원본값 사용 )
      markWriteStarted();
      const policyId = await this.policies.saveApprovedPolicy(
        manager,
        { ...policy, contentHash: review.contentHash, viewCount: sourcePolicy.viewCount },
        review.basePolicyId
      );
      // 대기 상태의 후보 -> 승인 상태로 갱신
      const closedAt = new Date();
      await this.reviews.approvePendingReview(manager, review.id, reviewedBy, closedAt);

      // 이 콜백이 끝난 뒤 COMMIT에 성공해야 호출자에게 응답이 전달됨
      return { id: review.id, status: 'APPROVED', policyId, closedAt: closedAt.toISOString() };
    }, options);
  }
}
