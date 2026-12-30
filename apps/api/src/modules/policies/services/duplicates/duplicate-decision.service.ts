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

  /** 해당 관계의 동일/중복 여부를 판단. 필요하면 그룹과 대표도 변경 */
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
        // 조회 당시의 그룹 목록을 현재 DB 값과 대조 (버전, 즉 조회 시점 확인)
        if (input.groupRevisions) checkGroupVersions(groups, input.groupRevisions);

        // 같은 그룹 내부에서 대표 변경은 거절 (decideGroup에서 처리)
        if (sameGroup && input.representativeSourcePolicyId) rejectConflictingDecision();
      }

      // 별개 판정과 같은 그룹 내 재확인은 그룹 구성을 유지
      let groupChanges: GroupChanges | undefined;

      if (confirmSame && !sameGroup) {
        // 소속을 바꾸려면 확인한 그룹 버전이 필요
        if (!input.groupRevisions) throw new BadRequestException();

        // 대표로 선정한 정책 검증
        const representative = selectRepresentative(members, input);

        const mergeLog = { ...log, relationId: id };

        // 관련된 모든 관계들을 각각 순회하면서 "동일"로 변경
        // 예: A-C를 동일로 확정하면 합쳐질 구성원 사이의 B-D는 동일로 변경
        for (const relation of relations) {
          // 위에서 직접 확정한 쌍은 제외
          if (relation.id === id) continue;
          // 별개, 연결해제 판정은 동일로 변경
          if (relation.decision !== 'DISTINCT' && relation.decision !== 'UNLINKED') continue;

          applyRelationDecision(relation, sameGroup, { ...mergeLog, action: 'GROUP_MERGE' });
          changedRelations.push(relation);
        }

        // 두 원본 모두 소속이 없으면, 그룹 생성 후 소속시킴
        if (groups.length === 0) {
          const newGroup = new PolicyDuplicateGroup();
          newGroup.id = randomUUID();
          newGroup.status = 'ACTIVE';
          newGroup.revision = 1;
          updateActiveGroup(newGroup, members, representative);
          newGroup.history = [{
            ...mergeLog, retainedGroupId: newGroup.id, before: null, after: groupSnapshot(newGroup, members),
          }];
          groupChanges = { newGroup, existingGroups: groups, members };

        // 기존 그룹 병합 or 편입
        } else {
          // 대표가 속한 그룹을 유지
          const retainedGroup = groups.find((group) => group.id === representative.duplicateGroupId) ?? groups[0];

          // 구성원을 옮기기 전에 각 그룹의 대표와 구성원을 이력용으로 복사
          const previousGroups = groups.map((group) => ({ group, before: groupSnapshot(group, members) }));
          // 해당 그룹에 ABCD를 소속시킴
          updateActiveGroup(retainedGroup, members, representative);

          // 병합으로 비워진 그룹을 종료. 유지한 그룹과 종료한 그룹 모두 변경 이력을 남김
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

      // 그룹과 관계를 저장하고 변경 정보를 리턴. (첫 저장 직전에 쓰기 시작을 표시)
      markWriteStarted();

      if (groupChanges) await this.repository.saveGroups(manager, groupChanges);

      await this.repository.saveRelations(manager, changedRelations);

      return this.read.detail(id, manager);
      // [ 최종 결과 ]
      // G1 (종료)
      // G2 (활성)
      // ├── A
      // ├── B
      // ├── C
      // └── D (대표)
    });
  }

  /** 그룹에서 대표 변경 또는 구성원 해제. 관련 쌍을 함께 갱신 */
  decideGroup(id: string, input: GroupDecision, actor: string) {
    return runAdminWriteTransaction(this.db, async ({ manager, markWriteStarted }) => {
      // 해당 그룹 조회 및 검증
      const { members, relations, groups } = await this.repository.lockMembers(manager, { groupId: id });
      const group = groups[0];
      if (!group) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
      if (group.revision !== input.revision) rejectStaleDecision();
      if (group.status !== 'ACTIVE' || members.length < 2) rejectConflictingDecision();

      // 이력 준비
      const before = groupSnapshot(group, members);
      const log = { action: input.action, reason: input.reason, actor, at: new Date().toISOString() };

      // 대표 정책 변경: 변경할 대표를 검증 후, 해당 그룹에서 변경할 대표로 변경
      if (input.action === 'SET_REPRESENTATIVE') {
        updateActiveGroup(group, members, selectRepresentative(members, input));

      // 구성원 해제
      } else {
        // 해제할 구성원
        const removed = members.find((row) => row.id === input.sourcePolicyId);
        if (!removed) rejectConflictingDecision();
        // 나머지 구성원
        const remaining = members.filter((row) => row !== removed);

        // 후임 대표가 필요한가: 해당 구성원이 대표이고, 나머지 구성원이 2개 이상
        const needsSuccessor = removed.id === group.representativeSourcePolicyId && remaining.length >= 2;
        // 후임 필요없는데 대표 지정했으면 거절
        if (!needsSuccessor && 'representativeSourcePolicyId' in input) rejectConflictingDecision();
        // 후임 대표를 지정
        const successor = needsSuccessor ? selectRepresentative(remaining, input) : undefined;
        // 해당 구성원은 그룹 소속 제거 및 숨김 해제
        detachMember(removed);

        // 그룹 구성원 수에 따라 종료 or 유지
        if (remaining.length < 2) {
          closeGroup(group);
          for (const member of remaining) detachMember(member);
        } else {
          updateActiveGroup(group, remaining, successor);
        }

        // 해제된 정책이 포함된 (중복 or 후보) 관계 정리
        const unlinkedPairs = relations.filter((row) =>
          (row.leftSourcePolicyId === removed.id ||
          row.rightSourcePolicyId === removed.id)
          &&
          (row.decision === 'SAME' ||
          (row.decision === 'UNDECIDED' && row.isCandidate))
        );

        for (const pair of unlinkedPairs)
          applyRelationDecision(pair, true, { ...log, action: input.action });

        // 변경된 관계들을 DB에 저장
        markWriteStarted();
        await this.repository.saveRelations(manager, unlinkedPairs);
      }

      group.revision++;
      group.history.push({ ...log, before, after: groupSnapshot(group, members) });
      // 그룹 정보 및 이력 저장 후 반영된 그룹 정보를 반환
      markWriteStarted();
      await this.repository.saveGroups(manager, { existingGroups: groups, members });
      return this.read.group(id, manager);
    });
  }
}
