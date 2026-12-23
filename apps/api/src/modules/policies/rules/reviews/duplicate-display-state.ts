import type { DuplicateSummary } from '@youth-kkultong/shared';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';

/** 원래 판단은 보존하고 같은 그룹의 재검수 상황에 따라 대기 여부를 계산 */
export function duplicateState(
  pair: Pick<PolicyDuplicateRelation, 'decision' | 'needsReview' | 'isCandidate'>,
  sameGroup: boolean, groupNeedsReview: boolean,
): DuplicateSummary['state'] {
  if (pair.decision === 'SAME') return pair.needsReview ? 'REVIEW_REQUIRED' : 'CONFIRMED';
  if (pair.decision !== 'UNDECIDED') return pair.decision;
  if (!pair.isCandidate) return 'INACTIVE';
  return sameGroup && !groupNeedsReview ? 'SAME_GROUP' : 'PENDING';
}

/** 내용 승인 전에 양쪽 원본에서 확인할 관계를 구별 */
export function isUnresolved(state: DuplicateSummary['state']): boolean {
  return state === 'PENDING' || state === 'REVIEW_REQUIRED';
}

/** 대표 승인 전에는 기존 노출을 유지하고 아직 공개되지 않은 하위 원본은 숨김 */
export function shouldHideFromList({
  isRepresentative, isRepresentativePending, hasPublishedPolicy, wasHidden,
}: {
  isRepresentative: boolean;
  isRepresentativePending: boolean;
  hasPublishedPolicy: boolean;
  wasHidden: boolean;
}): boolean {
  if (!isRepresentativePending) return !isRepresentative;
  return wasHidden || (!isRepresentative && !hasPublishedPolicy);
}
