import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { rejectReviewSchema } from '@youth-kkultong/shared';
import type { RejectReviewRequest, ReviewActionResponse } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import { getPolicyReviewConflict } from '../../rules/reviews/policy-review-eligibility';
import { runReviewTransaction } from './policy-review-transaction';
import { ReviewExecutionError } from '../../types/policy-review-execution.types';
import type { ReviewExecutionOptions } from '../../types/policy-review-execution.types';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';

/** 잠금 후 검수 조건을 확인하고 거절 사유와 처리 이력을 함께 확정 */
@Injectable()
export class PolicyReviewRejectionService {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(PolicyReviewRepository) private readonly reviews: PolicyReviewRepository,
  ) {}

  /** 화면의 두 해시와 필수 사유로 대기 후보를 거절. 공개 UUID와 처리 시각 반환 */
  async reject(id: string, request: RejectReviewRequest, reviewedBy: string, options?: ReviewExecutionOptions): Promise<ReviewActionResponse> {
    // 스키마 검증
    const parsed = rejectReviewSchema.safeParse(request);
    if (!parsed.success) {
      const error = new BadRequestException('요청값이 올바르지 않습니다.');
      if (options?.batch) throw new ReviewExecutionError('VALIDATION', 'NOT_COMMITTED', 'OPERATION_FAILED', false, error);
      throw error;
    }

    return runReviewTransaction(this.dataSource, async ({ manager, markWriteStarted }) => {
      // 원본, 후보, 공개본을 조회 후 잠금
      const context = await this.reviews.findReviewForUpdate(manager, id);
      if (!context) throw new NotFoundException({ code: 'REVIEW_NOT_FOUND' });

      // 검수 가능한지 검증
      const conflict = getPolicyReviewConflict(context, request);
      if (conflict) throw new ConflictException({ code: conflict });

      // 후보의 처리 정보만 기록하고 같은 종료 시각을 응답에도 사용
      markWriteStarted();
      const closedAt = new Date();
      await this.reviews.rejectPendingReview(manager, id, reviewedBy, parsed.data.reason, closedAt);
      return {
        id, status: 'REJECTED', policyId: context.publicPolicy?.id ?? null, closedAt: closedAt.toISOString(),
      };
    }, options);
  }
}
