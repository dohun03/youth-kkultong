import { Injectable } from '@nestjs/common';
import { In, type EntityManager } from 'typeorm';
import { PolicyDuplicateGroup } from '../entities/policy-duplicate-group.entity';
import { PolicyDuplicateRelation } from '../entities/policy-duplicate-relation.entity';
import { PolicyReview } from '../entities/policy-review.entity';
import { Policy } from '../entities/policy.entity';
import { SourcePolicy } from '../entities/source-policy.entity';

/** 판단에 필요한 원본의 버전, 기존 노출과 현재 승인 버전 */
export type DuplicateMember = Pick<SourcePolicy, 'id' | 'duplicateGroupId' | 'duplicateHidden' | 'contentHash'>
  & { publishedHash: string | null };

/** 한 번의 판단으로 저장할 그룹과 구성원 */
export interface GroupChanges {
  newGroup?: PolicyDuplicateGroup;
  existingGroups: PolicyDuplicateGroup[];
  members: DuplicateMember[];
}

/** 전역 잠금 안에서 편집 범위의 행을 잠그고 변경한 값만 저장 */
@Injectable()
export class DuplicateDecisionRepository {
  /**
   * 관계 양쪽과 소속 그룹, 또는 편집할 단일 그룹의 모든 구성원을 기본 키 순으로 잠금.
   * - members: 원본 정책 정보 + 승인본 해시.
   * - relations: 구성원 간 중복 관계.
   * - groups: 관련 그룹 정보.
   */
  async lockMembers(manager: EntityManager, target: { pairId: string } | { groupId: string }) {
    const pairSourceIds: string[] = [];
    const groupIds = new Set<string>();

    if ('pairId' in target) {
      // 쌍의 양끝은 고정돼 있으므로 잠글 범위만 먼저 찾고 실제 판단은 행 잠금 뒤에 읽음
      const pair = await manager.findOne(PolicyDuplicateRelation, {
        where: { id: target.pairId }, select: { leftSourcePolicyId: true, rightSourcePolicyId: true },
      });
      if (pair) {
        // 그룹이 없는 원본도 잠금 대상이므로 비교할 두 ID는 별도로 보관
        pairSourceIds.push(pair.leftSourcePolicyId, pair.rightSourcePolicyId);
        const pairPolicies = await manager.find(SourcePolicy, {
          select: { duplicateGroupId: true },
          where: { id: In(pairSourceIds) },
        });
        for (const policy of pairPolicies) {
          if (policy.duplicateGroupId) groupIds.add(policy.duplicateGroupId);
        }
      }
    } else {
      // 대표 변경과 구성원 해제는 지정한 그룹만 편집
      groupIds.add(target.groupId);
    }

    // 원본 → 대기 후보 → 승인본 → 구성원 사이의 관계 → 그룹 순으로 잠금
    // 수집과 같은 잠금 순서를 지켜 교착 위험을 줄임

    // 비교할 두 원본과 각 원본이 속한 그룹의 구성원까지 포함
    const originals = await manager.createQueryBuilder(SourcePolicy, 's')
      .select(['s.id', 's.contentHash', 's.duplicateGroupId', 's.duplicateHidden'])
      .where('s.id = ANY(:pairSourceIds) OR s.duplicateGroupId = ANY(:groups)', {
        pairSourceIds, groups: [...groupIds],
      })
      .orderBy('s.id', 'ASC').setLock('pessimistic_write').getMany();
    const memberIds = originals.map((row) => row.id);

    // 대기 중인 내용 검수는 판단 도중 승인이나 거절이 끼어들지 않도록 잠금만 획득
    await manager.createQueryBuilder(PolicyReview, 'r').select('r.id')
      .where("r.sourcePolicyId = ANY(:memberIds) AND r.status = 'PENDING'", { memberIds })
      .orderBy('r.id', 'ASC').setLock('pessimistic_write').getRawMany();

    // 대표로 선택할 원본이 이미 승인된 버전인지 비교할 때 사용할 해시
    const published = await manager.createQueryBuilder(Policy, 'p')
      .innerJoin(SourcePolicy, 's', 's.source = p.source AND s.externalId = p.externalId')
      .select('s.id', 'id').addSelect('p.contentHash', 'hash').where('s.id = ANY(:memberIds)', { memberIds })
      .orderBy('p.id', 'ASC').setLock('pessimistic_write', undefined, ['p']).getRawMany<{ id: string; hash: string }>();

    // 양쪽 모두 구성원인 관계만 잠가 병합이나 해제 시 그룹 밖의 판단을 보호
    const relations = await manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .where('pair.leftSourcePolicyId = ANY(:memberIds) AND pair.rightSourcePolicyId = ANY(:memberIds)', { memberIds })
      .orderBy('pair.id', 'ASC').setLock('pessimistic_write').getMany();

    // 화면에서 확인한 그룹 버전과 비교하고 변경 이력을 이어 쓸 그룹을 잠금
    const groups = await manager.createQueryBuilder(PolicyDuplicateGroup, 'g')
      .where('g.id = ANY(:groups)', { groups: [...groupIds] })
      .orderBy('g.id', 'ASC').setLock('pessimistic_write').getMany();

    // 승인본이 없는 원본은 publishedHash를 null로 전달
    const publishedHashById = new Map(published.map(({ id, hash }) => [id, hash]));
    const members: DuplicateMember[] = originals.map((row) => ({
      ...row,
      publishedHash: publishedHashById.get(row.id) ?? null,
    }));
    return { members, relations, groups };
  }

  /** 변경된 쌍의 판단과 이력을 한 묶음으로 저장 */
  async saveRelations(manager: EntityManager, rows: PolicyDuplicateRelation[]) {
    if (!rows.length) return;
    // 병합이나 해제로 바뀐 쌍마다 이력이 다르므로 UUID로 변경값을 연결
    const changes = rows.map(({ id, revision, decision, isCandidate, needsReview, history }) =>
      ({ id, revision, decision, isCandidate, needsReview, history }));
    const schema = manager.dataSource.driver.escape(manager.getRepository(PolicyDuplicateRelation).metadata.schema ?? 'public');
    const [, count] = await manager.query(`UPDATE ${schema}.policy_duplicate_relations AS r
      SET decision = v.decision, revision = v.revision, is_candidate = v."isCandidate",
          needs_review = v."needsReview", history = v.history, updated_at = CURRENT_TIMESTAMP
      FROM jsonb_to_recordset($1::jsonb) AS v(id uuid, revision integer, decision text,
        "isCandidate" boolean, "needsReview" boolean, history jsonb)
      WHERE r.id = v.id`, [JSON.stringify(changes)]);
    if (count !== changes.length) throw new Error('중복 판단 저장 건수가 일치하지 않습니다.');
  }

  /** 그룹과 구성원 소속을 차례로 저장하고 커밋 시 대표 외래 키 검사 */
  async saveGroups(manager: EntityManager, { newGroup, existingGroups, members }: GroupChanges) {
    const groups = manager.getRepository<Omit<PolicyDuplicateGroup, 'history'> & { history: unknown }>(PolicyDuplicateGroup);
    if (newGroup) await groups.insert(newGroup);
    for (const group of existingGroups) {
      const { id, revision, status, representativeSourcePolicyId, pendingRepresentativeContentHash, history } = group;
      const result = await groups.update(id, {
        revision, status, representativeSourcePolicyId, pendingRepresentativeContentHash, history,
      });
      if (result.affected !== 1) throw new Error('중복 그룹을 갱신할 수 없습니다.');
    }

    // 소속 해제된 원본도 목록에 보이므로 그룹에 남을 노출 대상과 먼저 구분
    const visibleIds: string[] = [];
    const hiddenIds: string[] = [];
    const detachedIds: string[] = [];
    for (const member of members) {
      if (member.duplicateGroupId === null) detachedIds.push(member.id);
      else if (member.duplicateHidden) hiddenIds.push(member.id);
      else visibleIds.push(member.id);
    }

    // 병합 뒤 남는 활성 그룹은 최대 하나이며, 종료한 경우에는 소속 해제만 저장
    const activeGroupId = newGroup?.id ?? existingGroups.find((group) => group.status === 'ACTIVE')?.id ?? null;
    const updates = [
      { ids: visibleIds, duplicateGroupId: activeGroupId, duplicateHidden: false },
      { ids: hiddenIds, duplicateGroupId: activeGroupId, duplicateHidden: true },
      { ids: detachedIds, duplicateGroupId: null, duplicateHidden: false },
    ];
    // 수집과 같은 잠금 순서를 지켜 교착 위험을 줄임

    // 비교할 두 원본과 각 원본이 속한 그룹의 구성원까지 포함
    const originals = manager.getRepository<Pick<SourcePolicy, 'id' | 'duplicateGroupId' | 'duplicateHidden'>>(SourcePolicy);
    for (const { ids, duplicateGroupId, duplicateHidden } of updates) {
      if (!ids.length) continue;
      const result = await originals.update({ id: In(ids) }, { duplicateGroupId, duplicateHidden });
      if (result.affected !== ids.length) throw new Error('그룹 구성원 저장 건수가 일치하지 않습니다.');
    }
  }
}
