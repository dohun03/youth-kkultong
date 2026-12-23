import { duplicateState, hideFromList, isUnresolved } from '../../../src/modules/policies/rules/reviews/duplicate-state';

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
    [true, false, true, true, false],
    [false, false, true, false, true],
    [true, true, true, true, true],
    [true, true, true, false, false],
    [false, true, true, false, false],
    [false, true, true, true, true],
    [false, true, false, false, true],
    [true, true, false, false, false],
  ])('대표 %s 승인 대기 %s 승인본 있음 %s 기존 숨김 %s → 숨김 %s',
    (representative, pending, published, hidden, expected) => {
      expect(hideFromList(representative, pending, published, hidden)).toBe(expected);
    });
});
