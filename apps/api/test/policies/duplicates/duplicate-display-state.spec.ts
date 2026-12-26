import { duplicateState, shouldHideFromList, isUnresolved } from '../../../src/modules/policies/rules/duplicates/duplicate-display-state';

describe('그룹의 미확인 중복과 대표 목록 전환', () => {
  it.each([
    ['UNDECIDED', false, false, false, false, 'INACTIVE', false],
    ['UNDECIDED', true, true, false, false, 'PENDING', true],
    ['UNDECIDED', true, true, true, false, 'SAME_GROUP', false],
    ['UNDECIDED', true, true, true, true, 'PENDING', true],
    ['SAME', true, false, true, true, 'CONFIRMED', false],
    ['SAME', false, true, true, true, 'REVIEW_REQUIRED', true],
    ['DISTINCT', true, false, false, false, 'DISTINCT', false],
    ['UNLINKED', true, false, false, false, 'UNLINKED', false],
  ] as const)('판단 %s 후보 %s 재검수 %s 같은 그룹 %s 그룹 재검수 %s → %s',
    (decision, isCandidate, needsReview, sameGroup, groupNeedsReview, expected, unresolved) => {
      const state = duplicateState({ decision, isCandidate, needsReview }, sameGroup, groupNeedsReview);
      expect(state).toBe(expected);
      expect(isUnresolved(state)).toBe(unresolved);
    });

  it.each([
    { isRepresentative: true, isRepresentativePending: false, hasPublishedPolicy: true, wasHidden: true, expected: false },
    { isRepresentative: false, isRepresentativePending: false, hasPublishedPolicy: true, wasHidden: false, expected: true },
    { isRepresentative: true, isRepresentativePending: true, hasPublishedPolicy: true, wasHidden: true, expected: true },
    { isRepresentative: true, isRepresentativePending: true, hasPublishedPolicy: true, wasHidden: false, expected: false },
    { isRepresentative: false, isRepresentativePending: true, hasPublishedPolicy: true, wasHidden: false, expected: false },
    { isRepresentative: false, isRepresentativePending: true, hasPublishedPolicy: true, wasHidden: true, expected: true },
    { isRepresentative: false, isRepresentativePending: true, hasPublishedPolicy: false, wasHidden: false, expected: true },
    { isRepresentative: true, isRepresentativePending: true, hasPublishedPolicy: false, wasHidden: false, expected: false },
  ])('대표 $isRepresentative 승인 대기 $isRepresentativePending 승인본 있음 $hasPublishedPolicy 기존 숨김 $wasHidden → 숨김 $expected',
    ({ expected, ...input }) => {
      expect(shouldHideFromList(input)).toBe(expected);
    });
});
