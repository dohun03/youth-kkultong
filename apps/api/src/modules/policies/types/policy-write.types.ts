import type { Policy } from '../entities/policy.entity';

/** 수집 변환과 검수 승인의 공개 저장에 사용할 정책 값 */
// MVP4 공통 컬럼의 쓰기 연결은 수집 Step 2와 승인 Step 7에서 추가
export type PolicyWriteInput = Omit<Policy, 'id' | 'createdAt' | 'updatedAt' | 'sourceRegisteredAt' | 'sourceModifiedAt'
  | 'targetText' | 'categories' | 'conditionStates'> & {
  // 원본의 시간대 없는 시각은 문자열로 전달
  sourceRegisteredAt: string | null;
  sourceModifiedAt: string | null;
};

