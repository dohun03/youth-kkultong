import type { Policy } from '../entities/policy.entity';
import type { SourcePolicy } from '../entities/source-policy.entity';

/** 검수 승인의 공개 저장에 사용할 정책 값 */
export type PolicyWriteInput = Omit<Policy, 'id' | 'createdAt' | 'updatedAt' | 'sourceRegisteredAt' | 'sourceModifiedAt'
  | 'targetText' | 'categories' | 'conditionStates'> & Partial<Pick<Policy, 'targetText' | 'categories' | 'conditionStates'>> & {
  // 원본의 시간대 없는 시각은 문자열로 전달
  sourceRegisteredAt: string | null;
  sourceModifiedAt: string | null;
};

/** 출처별 변환을 끝내고 원본 저장에 넘기는 값 */
export type PolicyCollectionInput = Pick<SourcePolicy,
  'source' | 'externalId' | 'title' | 'rawJson' | 'contentHash' | 'viewCount' | 'categories' | 'normalizedTitle'
>;
