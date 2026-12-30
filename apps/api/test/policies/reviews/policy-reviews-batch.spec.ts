import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { BatchReviewItem, ReviewActionResponse } from '@youth-kkultong/shared';
import { PolicyReviewsBatchService } from '../../../src/modules/policies/services/reviews/policy-reviews-batch.service';
import type { PolicyReviewApprovalService } from '../../../src/modules/policies/services/reviews/policy-review-approval.service';
import type { PolicyReviewRejectionService } from '../../../src/modules/policies/services/reviews/policy-review-rejection.service';
import { AdminWriteError } from '../../../src/modules/policies/types/admin-write.types';

/** 공개 결과에 내부 SQL 원문이 섞이지 않는지 확인할 오류 준비 */
function failure(cause: unknown, outcome: 'NOT_COMMITTED' | 'UNKNOWN' = 'NOT_COMMITTED') {
  return new AdminWriteError('WRITE', outcome, 'OPERATION_FAILED', outcome === 'NOT_COMMITTED', cause);
}
/** 후보별 성공 응답 준비 */
function success(id: string): ReviewActionResponse {
  return { id, status: 'APPROVED', policyId: null, closedAt: '2026-11-18T00:00:00.000Z' };
}

// 승인과 거절 모두 같은 집계와 순서를 확인
// 아래 자료는 HTTP 입력 검증 이후의 서비스 실행만 검증
const candidates: BatchReviewItem[] = Array.from({ length: 100 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  contentHash: 'a'.repeat(64), baseContentHash: null,
}));

describe.each(['approve', 'reject'] as const)('후보별 일괄 %s 서비스', (action) => {
  let service: PolicyReviewsBatchService;
  let process: jest.Mock;
  beforeEach(() => {
    process = jest.fn(async (id: string) => success(id));
    service = new PolicyReviewsBatchService(
      { approve: process } as unknown as PolicyReviewApprovalService,
      { reject: process } as unknown as PolicyReviewRejectionService,
    );
  });
  function run(items = candidates.slice(0, 3)) {
    return action === 'approve' ? service.approve({ items, confirmYouthRelevance: true }, 'reviewer')
      : service.reject({ items, reason: '공통 거절 사유' }, 'reviewer');
  }

  it('100건의 입력 순서, 두 해시, 인증 처리자와 일괄 옵션을 유지한다', async () => {
    const result = await run(candidates);
    expect(result.items.map((item) => item.id)).toEqual(candidates.map((item) => item.id));
    expect(result.summary).toEqual({ total: 100, success: 100, conflict: 0, failed: 0, unknown: 0 });
    candidates.forEach((item, index) => expect(process).toHaveBeenNthCalledWith(index + 1,
      item.id, { contentHash: item.contentHash, baseContentHash: null,
        ...(action === 'reject' ? { reason: '공통 거절 사유' } : { confirmYouthRelevance: true }) }, 'reviewer', { batch: true }));
  });

  it('앞 후보가 끝나기 전에는 다음 후보를 시작하지 않는다', async () => {
    let finish!: (value: ReviewActionResponse) => void;
    process.mockImplementationOnce(() => new Promise<ReviewActionResponse>((resolve) => { finish = resolve; }));
    const pending = run();
    expect(process).toHaveBeenCalledTimes(1);
    finish(success(candidates[0].id));
    expect((await pending).summary.success).toBe(3);
  });

  it('성공, 충돌, 실패와 불명 결과를 원문 없이 모으고 뒤 후보도 실행한다', async () => {
    process.mockRejectedValueOnce(failure(new ConflictException({ code: 'REVIEW_CONTENT_CONFLICT', message: 'private SQL' })));
    process.mockResolvedValueOnce(success(candidates[1].id));
    process.mockRejectedValueOnce(failure(new Error('private SQL 거절 사유')));
    process.mockRejectedValueOnce(failure(new Error('private COMMIT'), 'UNKNOWN'));
    const result = await run(candidates.slice(0, 5));
    expect(result.items.map((item) => item.outcome)).toEqual(['CONFLICT', 'SUCCESS', 'FAILED', 'UNKNOWN', 'SUCCESS']);
    expect(result.summary).toEqual({ total: 5, success: 2, conflict: 1, failed: 1, unknown: 1 });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(process).toHaveBeenCalledTimes(5);
  });

  it.each(['REVIEW_NOT_PENDING', 'REVIEW_CONTENT_CONFLICT', 'REVIEW_BASE_CONFLICT'])('허용한 409 코드 %s만 보존한다', async (code) => {
    process.mockRejectedValueOnce(failure(new ConflictException({ code })));
    expect((await run()).items[0]).toMatchObject({ outcome: 'CONFLICT', code });
  });

  it.each([
    [new NotFoundException({ code: 'REVIEW_NOT_FOUND' }), 'REVIEW_NOT_FOUND'],
    [new BadRequestException('private reason'), 'BAD_REQUEST'],
    [new ConflictException({ code: 'private SQL' }), 'INTERNAL_SERVER_ERROR'],
    [new ConflictException({ code: 'constructor' }), 'INTERNAL_SERVER_ERROR'],
    [new Error('private SQL'), 'INTERNAL_SERVER_ERROR'],
  ])('미반영 오류에서 허용한 정보만 반환한다', async (cause, code) => {
    process.mockRejectedValueOnce(failure(cause));
    const result = await run();
    expect(result.items[0]).toMatchObject({ outcome: 'FAILED', code });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('UNKNOWN은 내부 원인이 409여도 충돌로 바꾸지 않는다', async () => {
    process.mockRejectedValueOnce(failure(new ConflictException({ code: 'REVIEW_NOT_PENDING' }), 'UNKNOWN'));
    expect((await run()).items[0]).toMatchObject({ outcome: 'UNKNOWN', code: 'REVIEW_OUTCOME_UNKNOWN' });
  });

  it('반영 근거가 없는 예외도 UNKNOWN으로 보수적으로 처리하고 다음 후보를 실행한다', async () => {
    process.mockRejectedValueOnce(new Error('private unexpected'));
    const result = await run();
    expect(result.summary).toEqual({ total: 3, success: 2, conflict: 0, failed: 0, unknown: 1 });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('모든 항목이 실패해도 합계와 요청 순서를 유지한다', async () => {
    process.mockRejectedValue(failure(new Error('private failure')));
    const result = await run();
    expect(result.summary).toEqual({ total: 3, success: 0, conflict: 0, failed: 3, unknown: 0 });
    expect(result.items.map((item) => item.id)).toEqual(candidates.slice(0, 3).map((item) => item.id));
  });
});
