import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { PolicyDuplicateGroup } from '../../entities/policy-duplicate-group.entity';
import { DuplicateDecisionRepository } from '../../repositories/duplicate-decision.repository';
import { applyMembership, changePair, checkGroupVersions, conflict, detach, groupSnapshot,
  selectRepresentative, stale } from '../../rules/reviews/duplicate-decision';
import { DuplicateReadService } from './duplicate-read.service';
import { runReviewTransaction } from './policy-review-transaction';

/** 수집과 같은 전역 잠금 안에서 관계, 그룹 이력과 목록 노출을 함께 확정 */
@Injectable()
export class DuplicateDecisionService {
  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    @Inject(DuplicateDecisionRepository) private readonly repository: DuplicateDecisionRepository,
    @Inject(DuplicateReadService) private readonly read: DuplicateReadService,
  ) {}

  /** 동일 정책을 확정할 때 두 그룹의 모든 관계를 확인한 뒤 선택한 대표 쪽으로 합류 */
  decidePair(id: string, input: RelationDecision, actor: string) {
    return runReviewTransaction(this.db, async ({ manager, markWriteStarted }) => {
      const { members, relations, groups } = await this.repository.lockMembers(manager, { pairId: id });
      const pair = relations.find((row) => row.id === id);
      if (!pair) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
      if (pair.revision !== input.revision) stale();

      const left = members.find((member) => member.id === pair.leftSourcePolicyId)!;
      const right = members.find((member) => member.id === pair.rightSourcePolicyId)!;
      const sameGroup = left.duplicateGroupId !== null && left.duplicateGroupId === right.duplicateGroupId;
      const log = { action: input.action, reason: input.reason, actor, at: new Date().toISOString() };
      changePair(pair, sameGroup, log);

      if (input.action === 'CONFIRM_SAME') {
        if (input.groupRevisions) checkGroupVersions(groups, input.groupRevisions);
        if (sameGroup) {
          // 같은 그룹 내부에서는 쌍만 재확인하며 대표 변경은 별도 그룹 결정으로 처리
          if (input.representativeSourcePolicyId) conflict();
        } else {
          if (!input.groupRevisions) throw new BadRequestException();
          const selected = selectRepresentative(members, input);
          if (relations.some((row) => row.decision === 'DISTINCT' || row.decision === 'UNLINKED')) conflict();

          // 한쪽만 그룹이면 새로 들어오는 원본을 대표로 골라도 기존 그룹 ID를 유지
          if (!groups.length) {
            groups.push(Object.assign(new PolicyDuplicateGroup(), {
              id: randomUUID(), status: 'ACTIVE', revision: 0, history: [],
            }));
          }
          const retained = groups.find((group) => group.id === selected.duplicateGroupId) ?? groups[0];
          const before = groups.map((group) => group.revision ? groupSnapshot(group, members) : null);
          applyMembership(retained, members, selected);
          for (const [index, group] of groups.entries()) {
            if (group !== retained) applyMembership(group, []);
            group.revision++;
            group.history.push({ ...log, relationId: id, retainedGroupId: retained.id,
              before: before[index], after: groupSnapshot(group, members) });
          }
          markWriteStarted();
          await this.repository.saveGroups(manager, groups, members);
        }
      }

      markWriteStarted();
      await this.repository.saveRelations(manager, [pair]);
      return this.read.detail(id, manager);
    });
  }

  /** 대표 변경 또는 구성원 해제 시 관련 쌍을 함께 갱신하고 한 건 이하인 그룹 종료 */
  decideGroup(id: string, input: GroupDecision, actor: string) {
    return runReviewTransaction(this.db, async ({ manager, markWriteStarted }) => {
      const { members, relations, groups } = await this.repository.lockMembers(manager, { groupId: id });
      const group = groups[0];
      if (!group) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
      if (group.revision !== input.revision) stale();
      if (group.status !== 'ACTIVE' || members.length < 2) conflict();

      const before = groupSnapshot(group, members);
      const log = { action: input.action, reason: input.reason, actor, at: new Date().toISOString() };
      if (input.action === 'SET_REPRESENTATIVE') {
        applyMembership(group, members, selectRepresentative(members, input));
      } else {
        const removed = members.find((row) => row.id === input.sourcePolicyId);
        if (!removed) conflict();
        const remaining = members.filter((row) => row !== removed);
        const needsSuccessor = removed.id === group.representativeSourcePolicyId && remaining.length >= 2;
        if (!needsSuccessor && 'representativeSourcePolicyId' in input) conflict();
        const successor = needsSuccessor ? selectRepresentative(remaining, input) : undefined;
        detach(removed);
        applyMembership(group, remaining, successor);

        // 그룹 밖의 관계와 이미 근거가 사라진 미판정 쌍은 해제 대상에서 제외
        const affected = relations.filter((row) =>
          (row.leftSourcePolicyId === removed.id || row.rightSourcePolicyId === removed.id)
          && (row.decision === 'SAME' || (row.decision === 'UNDECIDED' && row.isCandidate)));
        for (const pair of affected) changePair(pair, true, { ...log, action: input.action });
        markWriteStarted();
        await this.repository.saveRelations(manager, affected);
      }
      group.revision++;
      group.history.push({ ...log, before, after: groupSnapshot(group, members) });
      markWriteStarted();
      await this.repository.saveGroups(manager, [group], members);
      return this.read.group(id, manager);
    });
  }
}
