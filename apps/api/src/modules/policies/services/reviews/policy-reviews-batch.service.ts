import { HttpException, Inject, Injectable } from '@nestjs/common';
import type {
  BatchRejectRequest, BatchReviewItem, BatchReviewRequest, BatchReviewResponse,
  BatchReviewResult, ReviewActionResponse,
} from '@youth-kkultong/shared';
import { PolicyWriteBusyError } from '../../repositories/policy-write-lock';
import { AdminWriteError } from '../../types/admin-write.types';
import { PolicyReviewApprovalService } from './policy-review-approval.service';
import { PolicyReviewRejectionService } from './policy-review-rejection.service';

/** 기존 개별 검수에서 허용한 오류 코드와 공개 안내만 유지 */
const conflictMessages = {
  UNRESOLVED_DUPLICATES: '중복 여부를 먼저 확인해 주세요.',
  REVIEW_NOT_PENDING: '이미 처리되었거나 대체된 검수 후보입니다.',
  REVIEW_CONTENT_CONFLICT: '검수 대상의 내용이 변경되었습니다.',
  REVIEW_BASE_CONFLICT: '검수 기준이 되는 공개 정책이 변경되었습니다.',
};

/** 한 후보의 내부 오류를 원문이 없는 안전한 결과로 변환 */
function failureResult(id: string, error: unknown): BatchReviewResult {
  // 반영 여부를 입증하지 못한 오류는 HTTP 원인보다 UNKNOWN 판정을 우선
  if (!(error instanceof AdminWriteError) || error.commitOutcome === 'UNKNOWN') {
    return { id, outcome: 'UNKNOWN', code: 'REVIEW_OUTCOME_UNKNOWN', message: '반영 여부를 확인할 수 없습니다. 현재 상태를 다시 확인해 주세요.' };
  }

  const cause = error.cause;
  if (cause instanceof PolicyWriteBusyError) {
    return { id, outcome: 'FAILED', code: 'SERVICE_UNAVAILABLE', message: '잠금 대기 시간을 초과해 검수가 반영되지 않았습니다.' };
  }
  if (cause instanceof HttpException) {
    const response = cause.getResponse();
    const code = typeof response === 'object' && response !== null && 'code' in response ? response.code : undefined;
    if (cause.getStatus() === 409 && typeof code === 'string'
      && Object.hasOwn(conflictMessages, code)) {
      return { id, outcome: 'CONFLICT', code, message: conflictMessages[code as keyof typeof conflictMessages] };
    }
    if (cause.getStatus() === 404 && code === 'REVIEW_NOT_FOUND') {
      return { id, outcome: 'FAILED', code, message: '검수 후보를 찾을 수 없습니다.' };
    }
    if (cause.getStatus() === 400) {
      return { id, outcome: 'FAILED', code: 'BAD_REQUEST', message: '검수 요청값이 올바르지 않습니다.' };
    }
  }
  return { id, outcome: 'FAILED', code: 'INTERNAL_SERVER_ERROR', message: '검수 처리에 실패했습니다.' };
}

/** 후보별 독립 트랜잭션을 순서대로 실행하고 결과와 건수를 조립 */
@Injectable()
export class PolicyReviewsBatchService {
  constructor(
    @Inject(PolicyReviewApprovalService) private readonly approval: PolicyReviewApprovalService,
    @Inject(PolicyReviewRejectionService) private readonly rejection: PolicyReviewRejectionService,
  ) {}

  /** 검증된 요청의 후보를 순서대로 승인 */
  approve(request: BatchReviewRequest, reviewedBy: string): Promise<BatchReviewResponse> {
    return this.run(
      request.items,
      (item) => this.approval.approve(
        item.id,
        { contentHash: item.contentHash, baseContentHash: item.baseContentHash, confirmYouthRelevance: request.confirmYouthRelevance },
        reviewedBy,
        { batch: true }
      )
    );
  }

  /** 검증된 요청의 모든 후보에 같은 사유를 전달해 순서대로 거절 */
  reject(request: BatchRejectRequest, reviewedBy: string): Promise<BatchReviewResponse> {
    return this.run(
      request.items,
      (item) => this.rejection.reject(
        item.id,
        { contentHash: item.contentHash, baseContentHash: item.baseContentHash, reason: request.reason },
        reviewedBy,
        { batch: true }
      )
    );
  }

  /** 한 후보가 끝난 뒤 다음 후보를 실행하고 실패도 같은 위치의 결과로 보존 */
  private async run(
    candidates: BatchReviewItem[],
    process: (item: BatchReviewItem) => Promise<ReviewActionResponse>,
  ): Promise<BatchReviewResponse> {
    const items: BatchReviewResult[] = [];
    const summary = { total: candidates.length, success: 0, conflict: 0, failed: 0, unknown: 0 };

    // 검수 후보들 순회하면서 처리
    for (const candidate of candidates) {
      let result: BatchReviewResult;
      try {
        result = {
          id: candidate.id,
          outcome: 'SUCCESS',
          result: await process(candidate)
        };
      } catch (error) {
        result = failureResult(candidate.id, error);
      }

      // 결과를 배열에 저장
      items.push(result);
      // 결과 카운트
      switch (result.outcome) {
        case 'SUCCESS': summary.success++; break;
        case 'CONFLICT': summary.conflict++; break;
        case 'FAILED': summary.failed++; break;
        case 'UNKNOWN': summary.unknown++; break;
      }
    }

    // 최종 결과 반환
    return { items, summary };
  }
}
