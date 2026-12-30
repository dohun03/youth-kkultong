import { ConflictException } from '@nestjs/common';
import { PolicyDuplicateRelation } from '../../../src/modules/policies/entities/policy-duplicate-relation.entity';
import { applyRelationDecision } from '../../../src/modules/policies/rules/duplicates/duplicate-decision';

const merge = {
  action: 'GROUP_MERGE', relationId: 'ac', actor: 'admin', reason: '모집 단위 일치', at: '2026-12-28T00:00:00Z',
} as const;

describe('병합으로 바뀌는 기존 중복 판단', () => {
  it.each(['DISTINCT', 'UNLINKED'] as const)('%s의 이전 이력과 현재 후보 여부를 보존한다', (decision) => {
    // 예전에 수동 재검수를 거친 뒤 관리자가 다시 판단하고 수집 근거가 사라진 관계
    const history = [{ action: 'REOPEN' }, { action: decision === 'DISTINCT' ? 'MARK_DISTINCT' : 'REMOVE_MEMBER' }];
    const pair = Object.assign(new PolicyDuplicateRelation(), {
      decision, needsReview: false, isCandidate: false, revision: 6, history: [...history], evidence: { codes: [] },
    });

    applyRelationDecision(pair, false, merge);

    expect(pair).toMatchObject({ decision: 'SAME', needsReview: false, isCandidate: false, revision: 7 });
    expect(pair.history).toEqual([...history, {
      ...merge, evidence: pair.evidence,
      before: { decision, isCandidate: false, needsReview: false },
      after: { decision: 'SAME', isCandidate: false, needsReview: false },
    }]);
  });

  it.each(['UNDECIDED', 'SAME'] as const)('병합 이력으로 %s의 검수 대기를 해제할 수 없다', (decision) => {
    const pair = Object.assign(new PolicyDuplicateRelation(), {
      decision, needsReview: true, isCandidate: true, revision: 3, history: [],
    });
    expect(() => applyRelationDecision(pair, false, merge)).toThrow(ConflictException);
    expect(pair).toMatchObject({ decision, needsReview: true, revision: 3, history: [] });
  });
});
