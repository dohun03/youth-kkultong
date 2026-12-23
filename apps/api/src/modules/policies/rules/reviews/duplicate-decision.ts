import { BadRequestException, ConflictException } from '@nestjs/common';
import type { GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import type { PolicyDuplicateGroup } from '../../entities/policy-duplicate-group.entity';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';
import type { DuplicateMember } from '../../repositories/duplicate-decision.repository';
import { shouldHideFromList } from './duplicate-display-state';

/** 판단 시각과 로그인한 관리자를 같은 요청의 모든 이력에 기록 */
type DecisionLog = { action: RelationDecision['action'] | 'REMOVE_MEMBER'; at: string; actor: string; reason: string };

/** 조회 후 버전이나 대표 원본이 바뀐 요청을 거부 */
export function rejectStaleDecision(): never {
  throw new ConflictException({ code: 'DUPLICATE_STALE' });
}

/** 현재 판단 또는 소속과 모순되는 요청을 거부 */
export function rejectConflictingDecision(): never {
  throw new ConflictException({ code: 'DUPLICATE_CONFLICT' });
}

/** 실제 활성 그룹의 집합과 화면에서 확인한 그룹 버전을 일대일로 대조 */
export function checkGroupVersions(groups: PolicyDuplicateGroup[], versions: { id: string; revision: number }[]) {
  if (versions.length !== groups.length || groups.some((group) => group.status !== 'ACTIVE' ||
    !versions.some((value) => value.id === group.id && value.revision === group.revision))) rejectStaleDecision();
}

/** 최신 원본을 확인한 구성원만 대표로 선택 */
export function selectRepresentative(members: DuplicateMember[], input: RelationDecision | GroupDecision) {
  if (!('representativeSourcePolicyId' in input) || !input.representativeSourcePolicyId ||
      !input.representativeContentHash) throw new BadRequestException();
  const selected = members.find((row) => row.id === input.representativeSourcePolicyId);
  if (!selected) rejectConflictingDecision();
  if (selected.contentHash !== input.representativeContentHash) rejectStaleDecision();
  return selected;
}

/** 수동 재검수는 동일 판단을 유지하고 별개나 해제 판단은 이전 이력에 남김 */
export function applyRelationDecision(pair: PolicyDuplicateRelation, sameGroup: boolean, log: DecisionLog) {
  const snapshot = () => ({ decision: pair.decision, needsReview: pair.needsReview, isCandidate: pair.isCandidate });
  const before = snapshot();
  switch (log.action) {
    case 'REOPEN':
      if (pair.needsReview) rejectConflictingDecision();
      if (pair.decision !== 'SAME') {
        pair.decision = 'UNDECIDED';
        pair.isCandidate = true;
      }
      pair.needsReview = true;
      break;
    case 'CONFIRM_SAME':
      if (!pair.needsReview || (pair.decision === 'SAME' && !sameGroup)) rejectConflictingDecision();
      pair.decision = 'SAME';
      pair.needsReview = false;
      break;
    case 'MARK_DISTINCT':
      if (sameGroup || pair.decision !== 'UNDECIDED' || !pair.needsReview) rejectConflictingDecision();
      pair.decision = 'DISTINCT';
      pair.needsReview = false;
      break;
    case 'REMOVE_MEMBER':
      pair.decision = 'UNLINKED';
      pair.needsReview = false;
      break;
  }
  pair.revision++;
  pair.history.push({ ...log, before, after: snapshot(), evidence: pair.evidence });
}

/** 소속 변경 전에 이력에 남길 구성과 대표 버전을 복사 */
export function groupSnapshot(group: PolicyDuplicateGroup, members: DuplicateMember[]) {
  return {
    status: group.status, representativeSourcePolicyId: group.representativeSourcePolicyId,
    pendingRepresentativeContentHash: group.pendingRepresentativeContentHash,
    memberIds: members.filter((member) => member.duplicateGroupId === group.id).map((member) => member.id),
  };
}

/** 활성 그룹의 대표 버전과 구성원별 목록 노출을 결정 */
export function updateActiveGroup(
  group: PolicyDuplicateGroup, members: DuplicateMember[], representative?: DuplicateMember,
) {
  // 다른 구성원만 해제하면 수집으로 최신 해시가 바뀌어도 기존에 지정한 대표 버전을 보존
  if (representative) {
    group.representativeSourcePolicyId = representative.id;
    group.pendingRepresentativeContentHash = representative.publishedHash === representative.contentHash
      ? null : representative.contentHash;
  }
  if (!members.some((member) => member.id === group.representativeSourcePolicyId)) rejectConflictingDecision();

  for (const member of members) {
    member.duplicateGroupId = group.id;
    member.duplicateHidden = shouldHideFromList({
      isRepresentative: member.id === group.representativeSourcePolicyId,
      isRepresentativePending: group.pendingRepresentativeContentHash !== null,
      hasPublishedPolicy: member.publishedHash !== null,
      wasHidden: member.duplicateHidden,
    });
  }
}

/** 그룹을 종료하고 대표 지정과 승인 대기를 해제 */
export function closeGroup(group: PolicyDuplicateGroup) {
  group.status = 'CLOSED';
  group.representativeSourcePolicyId = null;
  group.pendingRepresentativeContentHash = null;
}

/** 그룹을 떠난 원본의 독립 노출 복구 */
export function detachMember(member: DuplicateMember) {
  member.duplicateGroupId = null;
  member.duplicateHidden = false;
}
