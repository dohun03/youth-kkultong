import type { YouthCenterRawPolicy, YouthCenterListResponse } from './youth-center-response.schema';

/** 페이지 불일치·건수 오류·중복 정책의 위치와 원인을 전달한다. */
export class YouthCenterPageValidationError extends Error {
  /** 검증 실패 단계 */
  readonly stage = 'PAGE_VALIDATION';

  constructor(
    readonly pageNum: number,
    readonly attempts: number,
    readonly reason: 'PAGE_NUMBER_MISMATCH' | 'PAGE_SIZE_MISMATCH' | 'PAGE_SIZE_EXCEEDED'
      | 'PAGE_COUNT_MISMATCH' | 'DUPLICATE_POLICY_ID',
    readonly field: string,
    readonly details: { expected?: number; actual?: number; policyId?: string },
  ) {
    super(`온통청년 ${pageNum}페이지 검증에 실패했습니다 (${reason}, 필드: ${field}).`);
    this.name = 'YouthCenterPageValidationError';
  }
}

/** 구조 검증을 통과한 페이지의 요청 일치 여부·건수·정책 ID 중복을 검사한다. */
export function validateYouthCenterPage(
  body: YouthCenterListResponse,
  pageNum: number,
  pageSize: number,
  seenIds: Set<string>,
  attempts = 1,
): void {
  const { pagging, youthPolicyList } = body.result;

  // 요청·응답 페이지 번호와 크기 비교
  if (pagging.pageNum !== pageNum) {
    throw new YouthCenterPageValidationError(pageNum, attempts, 'PAGE_NUMBER_MISMATCH', 'result.pagging.pageNum', {
      expected: pageNum, actual: pagging.pageNum,
    });
  }
  if (pagging.pageSize !== pageSize) {
    throw new YouthCenterPageValidationError(pageNum, attempts, 'PAGE_SIZE_MISMATCH', 'result.pagging.pageSize', {
      expected: pageSize, actual: pagging.pageSize,
    });
  }

  // 페이지 최대 건수와 총 건수에 따른 예상 반환 건수 확인
  const count = youthPolicyList.length;
  if (count > pageSize) {
    throw new YouthCenterPageValidationError(pageNum, attempts, 'PAGE_SIZE_EXCEEDED', 'result.youthPolicyList', {
      expected: pageSize, actual: count,
    });
  }
  const expectedCount = Math.min(pageSize, Math.max(0, pagging.totCount - (pageNum - 1) * pageSize));
  if (count !== expectedCount) {
    throw new YouthCenterPageValidationError(pageNum, attempts, 'PAGE_COUNT_MISMATCH', 'result.youthPolicyList', {
      expected: expectedCount, actual: count,
    });
  }

  // 같은 페이지 및 앞서 통과한 페이지의 정책 ID 중복 검사
  const pageIds = new Set<string>();
  for (const [index, policy] of youthPolicyList.entries()) {
    if (pageIds.has(policy.plcyNo) || seenIds.has(policy.plcyNo)) {
      throw new YouthCenterPageValidationError(pageNum, attempts, 'DUPLICATE_POLICY_ID', `result.youthPolicyList.${index}.plcyNo`, {
        policyId: policy.plcyNo,
      });
    }
    pageIds.add(policy.plcyNo);
  }

  // 페이지 전체가 유효할 때만 수집 작업의 ID 집합에 반영
  for (const policyId of pageIds) seenIds.add(policyId);
}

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
