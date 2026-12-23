import { BadRequestException, ConflictException } from '@nestjs/common';
import type { GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import type { PolicyDuplicateGroup } from '../../entities/policy-duplicate-group.entity';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';
import type { DuplicateMember } from '../../repositories/duplicate-decision.repository';
import { hideFromList } from './duplicate-state';

/** 판단 시각과 로그인한 관리자를 같은 요청의 모든 이력에 기록 */
type DecisionLog = { action: RelationDecision['action'] | 'REMOVE_MEMBER'; at: string; actor: string; reason: string };

/** 조회 후 버전이나 대표 원본이 바뀐 요청을 거부 */
export function stale(): never {
  throw new ConflictException({ code: 'DUPLICATE_STALE' });
}

/** 현재 판단 또는 소속과 모순되는 요청을 거부 */
export function conflict(): never {
  throw new ConflictException({ code: 'DUPLICATE_CONFLICT' });
}

/** 실제 활성 그룹의 집합과 화면에서 확인한 그룹 버전을 일대일로 대조 */
export function checkGroupVersions(groups: PolicyDuplicateGroup[], versions: { id: string; revision: number }[]) {
  if (versions.length !== groups.length || groups.some((group) => group.status !== 'ACTIVE' ||
    !versions.some((value) => value.id === group.id && value.revision === group.revision))) stale();
}

/** 최신 원본을 확인한 구성원만 대표로 선택 */
export function selectRepresentative(members: DuplicateMember[], input: RelationDecision | GroupDecision) {
  if (!('representativeSourcePolicyId' in input) || !input.representativeSourcePolicyId ||
      !input.representativeContentHash) throw new BadRequestException();
  const selected = members.find((row) => row.id === input.representativeSourcePolicyId);
  if (!selected) conflict();
  if (selected.contentHash !== input.representativeContentHash) stale();
  return selected;
}

/** 수동 재검수는 동일 판단을 유지하고 별개나 해제 판단은 이전 이력에 남김 */
export function changePair(pair: PolicyDuplicateRelation, sameGroup: boolean, log: DecisionLog) {
  const snapshot = () => ({ decision: pair.decision, needsReview: pair.needsReview, isCandidate: pair.isCandidate });
  const before = snapshot();
  switch (log.action) {
    case 'REOPEN':
      if (pair.needsReview) conflict();
      if (pair.decision !== 'SAME') {
        pair.decision = 'UNDECIDED';
        pair.isCandidate = true;
      }
      pair.needsReview = true;
      break;
    case 'CONFIRM_SAME':
      if (!pair.needsReview || (pair.decision === 'SAME' && !sameGroup)) conflict();
      pair.decision = 'SAME';
      pair.needsReview = false;
      break;
    case 'MARK_DISTINCT':
      if (sameGroup || pair.decision !== 'UNDECIDED' || !pair.needsReview) conflict();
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

/** 합류, 대표 지정, 해제 후 남은 구성에 맞춰 목록 노출과 그룹 상태를 결정 */
export function applyMembership(
  group: PolicyDuplicateGroup, members: DuplicateMember[], selected?: DuplicateMember,
) {
  if (members.length < 2) {
    group.status = 'CLOSED';
    group.representativeSourcePolicyId = null;
    group.pendingRepresentativeContentHash = null;
    for (const member of members) detach(member);
    return;
  }
  // 대표를 그대로 두고 다른 구성원만 해제하면 수집으로 최신 해시가 바뀌어도 지정 버전을 보존
  if (selected) {
    group.representativeSourcePolicyId = selected.id;
    group.pendingRepresentativeContentHash = selected.publishedHash === selected.contentHash ? null : selected.contentHash;
  }
  if (!members.some((member) => member.id === group.representativeSourcePolicyId)) conflict();
  for (const member of members) {
    member.duplicateGroupId = group.id;
    member.duplicateHidden = hideFromList(member.id === group.representativeSourcePolicyId,
      group.pendingRepresentativeContentHash !== null, member.publishedHash !== null, member.duplicateHidden);
  }
}

/** 그룹을 떠난 원본의 독립 노출 복구 */
export function detach(member: DuplicateMember) {
  member.duplicateGroupId = null;
  member.duplicateHidden = false;
}
