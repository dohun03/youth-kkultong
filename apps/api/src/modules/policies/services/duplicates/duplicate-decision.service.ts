import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { PolicyDuplicateGroup } from '../../entities/policy-duplicate-group.entity';
import { DuplicateDecisionRepository } from '../../repositories/duplicate-decision.repository';
import type { GroupChanges } from '../../repositories/duplicate-decision.repository';
import {
  applyRelationDecision, checkGroupVersions, closeGroup, detachMember, groupSnapshot,
  rejectConflictingDecision, rejectStaleDecision, selectRepresentative, updateActiveGroup,
} from '../../rules/duplicates/duplicate-decision';
import { DuplicateReadService } from './duplicate-read.service';
import { runAdminWriteTransaction } from '../admin-write-transaction';

/** 수집과 같은 전역 잠금 안에서 관계, 그룹 이력과 목록 노출을 함께 확정 */
@Injectable()
export class DuplicateDecisionService {
  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    @Inject(DuplicateDecisionRepository) private readonly repository: DuplicateDecisionRepository,
    @Inject(DuplicateReadService) private readonly read: DuplicateReadService,
  ) {}

  /** 두 원본의 동일 여부를 판단하고, 필요한 경우 그룹도 함께 변경 */
  decidePair(id: string, input: RelationDecision, actor: string) {
    return runAdminWriteTransaction(this.db, async ({ manager, markWriteStarted }) => {
      // 해당 관계 ID의 '원본+승인본해시/관계/그룹' 조회
      // A-B와 C-D가 각각 한 그룹이면 A-C를 판단할 때, 네 원본을 모두 잠금
      const { members, relations, groups } = await this.repository.lockMembers(manager, { pairId: id });

      // 잠근 관계 중 관리자가 선택한 한 쌍을 찾음
      const pair = relations.find((relation) => relation.id === id);
      if (!pair) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
      // revision은 이 쌍의 변경 번호. 관리자가 조회한 번호와 현재 DB의 번호가 다르면 거부
      if (pair.revision !== input.revision) rejectStaleDecision();

      // 둘 다 그룹이 없으면 소속 ID가 null로 같아도 같은 그룹에 속한 것은 아님
      const left = members.find((member) => member.id === pair.leftSourcePolicyId)!;
      const right = members.find((member) => member.id === pair.rightSourcePolicyId)!;
      const sameGroup = left.duplicateGroupId !== null && left.duplicateGroupId === right.duplicateGroupId;

      const log = { action: input.action, reason: input.reason, actor, at: new Date().toISOString() };
      // 동일 확정 또는 별개 판정에 따라 전달받은 pair의 판단과 버전을 바꾸고 이력을 추가
      applyRelationDecision(pair, sameGroup, log);
      const changedRelations = [pair];

      // 같은 정책으로 확정한 경우에만 그룹 변경 여부를 확인
      const confirmSame = input.action === 'CONFIRM_SAME';
      if (confirmSame) {
        // 조회 당시의 그룹 목록을 보냈으면 각 그룹의 버전(ID, 변경 번호)를 현재 DB 값과 대조
        if (input.groupRevisions) checkGroupVersions(groups, input.groupRevisions);

        // 같은 그룹 내부에서는 쌍만 재확인 (대표 변경은 별도 그룹 결정으로 처리)
        if (sameGroup && input.representativeSourcePolicyId) rejectConflictingDecision();
      }

      // 별개 판정과 같은 그룹 내 재확인은 그룹 구성을 유지
      let groupChanges: GroupChanges | undefined;

      if (confirmSame && !sameGroup) {
        // 소속을 바꾸려면 확인한 그룹 버전이 필요
        if (!input.groupRevisions) throw new BadRequestException();
        const representative = selectRepresentative(members, input);

        // 그룹 이력에 이번 변경을 일으킨 관계 ID도 함께 기록
        const mergeLog = { ...log, relationId: id };

        // A-C를 동일로 확정하면 합쳐질 구성원 사이의 B-D 별개 판정이나 연결 해제도 동일로 변경
        // 직접 확정한 쌍은 이미 변경했으므로 제외하고, 미판정 쌍과 다른 쌍의 자동 재검수는 유지
        for (const relation of relations) {
          if (relation.id === id) continue;
          if (relation.decision !== 'DISTINCT' && relation.decision !== 'UNLINKED') continue;

          applyRelationDecision(relation, sameGroup, { ...mergeLog, action: 'GROUP_MERGE' });
          changedRelations.push(relation);
        }

        if (groups.length === 0) {
          // 두 원본 모두 소속이 없으면 그룹을 새로 만들고 이전 상태는 null로 기록
          const newGroup = new PolicyDuplicateGroup();
          newGroup.id = randomUUID();
          newGroup.status = 'ACTIVE';
          newGroup.revision = 1;
          updateActiveGroup(newGroup, members, representative);
          newGroup.history = [{
            ...mergeLog, retainedGroupId: newGroup.id, before: null, after: groupSnapshot(newGroup, members),
          }];
          groupChanges = { newGroup, existingGroups: groups, members };
        } else {
          // 두 그룹이면 선택한 대표의 그룹을 유지
          // 기존 그룹이 하나면 합류하는 원본이 대표가 돼도 그룹 ID를 유지
          const retainedGroup = groups.find((group) => group.id === representative.duplicateGroupId) ?? groups[0];

          // 구성원을 옮기기 전에 각 그룹의 대표와 구성원을 이력용으로 복사
          const previousGroups = groups.map((group) => ({ group, before: groupSnapshot(group, members) }));
          updateActiveGroup(retainedGroup, members, representative);

          // 병합으로 비워진 그룹을 종료하고, 유지한 그룹과 종료한 그룹 모두 변경 이력을 남김
          for (const { group, before } of previousGroups) {
            if (group !== retainedGroup) closeGroup(group);
            group.revision++;
            group.history.push({
              ...mergeLog, retainedGroupId: retainedGroup.id, before, after: groupSnapshot(group, members),
            });
          }
          groupChanges = { existingGroups: groups, members };
        }
      }

      // 첫 저장 직전에 쓰기 시작을 표시. 관계 저장이 실패하면 그룹 변경도 함께 롤백
      markWriteStarted();
      if (groupChanges) await this.repository.saveGroups(manager, groupChanges);
      // 직접 판단한 쌍과 병합으로 바뀐 쌍의 변경 번호와 이력을 한 번에 저장
      await this.repository.saveRelations(manager, changedRelations);

      // 커밋 전에 같은 트랜잭션으로 변경 결과를 읽어 상세 응답 구성
      return this.read.detail(id, manager);
    });
  }

  /** 대표 변경 또는 구성원 해제 시 관련 쌍을 함께 갱신하고 한 건 이하인 그룹 종료 */
  decideGroup(id: string, input: GroupDecision, actor: string) {
    return runAdminWriteTransaction(this.db, async ({ manager, markWriteStarted }) => {
      const { members, relations, groups } = await this.repository.lockMembers(manager, { groupId: id });
      const group = groups[0];
      if (!group) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
      if (group.revision !== input.revision) rejectStaleDecision();
      if (group.status !== 'ACTIVE' || members.length < 2) rejectConflictingDecision();

      const before = groupSnapshot(group, members);
      const log = { action: input.action, reason: input.reason, actor, at: new Date().toISOString() };
      if (input.action === 'SET_REPRESENTATIVE') {
        updateActiveGroup(group, members, selectRepresentative(members, input));
      } else {
        const removed = members.find((row) => row.id === input.sourcePolicyId);
        if (!removed) rejectConflictingDecision();
        const remaining = members.filter((row) => row !== removed);
        const needsSuccessor = removed.id === group.representativeSourcePolicyId && remaining.length >= 2;
        if (!needsSuccessor && 'representativeSourcePolicyId' in input) rejectConflictingDecision();
        const successor = needsSuccessor ? selectRepresentative(remaining, input) : undefined;
        detachMember(removed);
        if (remaining.length < 2) {
          closeGroup(group);
          for (const member of remaining) detachMember(member);
        } else {
          updateActiveGroup(group, remaining, successor);
        }

        // 그룹 밖의 관계와 이미 근거가 사라진 미판정 쌍은 해제 대상에서 제외
        const unlinkedPairs = relations.filter((row) =>
          (row.leftSourcePolicyId === removed.id || row.rightSourcePolicyId === removed.id)
          && (row.decision === 'SAME' || (row.decision === 'UNDECIDED' && row.isCandidate)));
        for (const pair of unlinkedPairs) applyRelationDecision(pair, true, { ...log, action: input.action });
        markWriteStarted();
        await this.repository.saveRelations(manager, unlinkedPairs);
      }
      group.revision++;
      group.history.push({ ...log, before, after: groupSnapshot(group, members) });
      markWriteStarted();
      await this.repository.saveGroups(manager, { existingGroups: groups, members });
      return this.read.group(id, manager);
    });
  }
}
