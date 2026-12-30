import { BadRequestException, ConflictException } from '@nestjs/common';
import type { GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import type { PolicyDuplicateGroup } from '../../entities/policy-duplicate-group.entity';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';
import type { DuplicateMember } from '../../repositories/duplicate-decision.repository';
import { shouldHideFromList } from './duplicate-display-state';

/** 판단 시각과 로그인한 관리자를 같은 요청의 모든 이력에 기록 */
type DecisionLog = { at: string; actor: string; reason: string } & (
  | { action: RelationDecision['action'] | 'REMOVE_MEMBER' }
  | { action: 'GROUP_MERGE'; relationId: string }
);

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
  // 조회 후 한쪽 원본이 다른 그룹에 편입됐거나 기존 그룹이 합쳐졌는지 확인
  if (versions.length !== groups.length) rejectStaleDecision();
  for (const group of groups) {
    const matches = versions.some((version) => version.id === group.id && version.revision === group.revision);
    if (group.status !== 'ACTIVE' || !matches) rejectStaleDecision();
  }
}

/** 최신 원본을 확인한 구성원만 대표로 선택 */
export function selectRepresentative(members: DuplicateMember[], input: RelationDecision | GroupDecision) {
  if (!('representativeSourcePolicyId' in input) || !input.representativeSourcePolicyId ||
      !input.representativeContentHash) throw new BadRequestException();
  // 대표는 비교 중인 두 원본 외에도 기존 그룹의 다른 구성원 중에서 선택 가능
  const selected = members.find((row) => row.id === input.representativeSourcePolicyId);
  if (!selected) rejectConflictingDecision();
  if (selected.contentHash !== input.representativeContentHash) rejectStaleDecision();
  return selected;
}

/**
 * 호출부의 pair 객체에 판단 결과와 이력을 기록.
 * 그룹 병합으로 바뀐 쌍은 직접 확정한 관계 ID도 함께 기록
 */
export function applyRelationDecision(pair: PolicyDuplicateRelation, sameGroup: boolean, log: DecisionLog) {
  const snapshot = () => ({ decision: pair.decision, needsReview: pair.needsReview, isCandidate: pair.isCandidate });
  const before = snapshot();
  switch (log.action) {
    case 'CONFIRM_SAME':
      // 별개 판정과 연결 해제는 바로 번복 가능. 근거를 잃은 미판정 쌍은 수집에서 다시 후보가 될 때까지 제외
      if (pair.decision === 'UNDECIDED' && !pair.needsReview) rejectConflictingDecision();
      // 이미 동일로 확정한 쌍은 같은 그룹에서 자동 재검수 대상이 됐을 때만 재확인 가능
      if (pair.decision === 'SAME' && (!sameGroup || !pair.needsReview)) rejectConflictingDecision();
      pair.decision = 'SAME';
      break;
    case 'GROUP_MERGE':
      // 직접 판단한 쌍 외에 이번 병합과 충돌하는 기존 판단만 변경
      if (pair.decision !== 'DISTINCT' && pair.decision !== 'UNLINKED') rejectConflictingDecision();
      pair.decision = 'SAME';
      break;
    case 'MARK_DISTINCT':
      // 같은 그룹의 두 원본을 분리하려면 먼저 그룹에서 구성원을 해제
      if (sameGroup || pair.decision !== 'UNDECIDED' || !pair.needsReview) rejectConflictingDecision();
      pair.decision = 'DISTINCT';
      break;
    case 'REMOVE_MEMBER':
      pair.decision = 'UNLINKED';
      break;
  }
  pair.needsReview = false;
  // 이전 변경 번호로 들어오는 요청을 거부할 수 있도록 번호를 올리고 판단 전후 상태를 기록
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
export function updateActiveGroup(group: PolicyDuplicateGroup, members: DuplicateMember[], representative?: DuplicateMember) {
  // 다른 구성원만 해제하면 수집으로 최신 해시가 바뀌어도 기존에 지정한 대표 버전을 보존
  if (representative) {
    group.representativeSourcePolicyId = representative.id;
    // 해당 대표가 이미 승인됐으면 즉시 노출, 아니면 승인 대기 (기존 노출 유지)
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

/** 해당 구성원의 그룹 소속을 제거하고 목록 숨김을 해제 */
export function detachMember(member: DuplicateMember) {
  member.duplicateGroupId = null;
  member.duplicateHidden = false;
}
