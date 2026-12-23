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

/** 전역 잠금 안에서 편집 범위의 행을 잠그고 변경한 값만 저장 */
@Injectable()
export class DuplicateDecisionRepository {
  /** 관계 양쪽과 소속 그룹, 또는 편집할 단일 그룹의 모든 구성원을 기본 키 순으로 잠금 */
  async lockMembers(manager: EntityManager, target: { pairId: string } | { groupId: string }) {
    const sourceIds: string[] = [];
    const groupIds = new Set<string>();
    if ('pairId' in target) {
      // 쌍의 양끝은 고정돼 있으므로 잠글 범위만 먼저 찾고 실제 판단은 행 잠금 뒤에 읽음
      const pair = await manager.findOne(PolicyDuplicateRelation, {
        where: { id: target.pairId }, select: { leftSourcePolicyId: true, rightSourcePolicyId: true },
      });
      if (pair) {
        sourceIds.push(pair.leftSourcePolicyId, pair.rightSourcePolicyId);
        const ends = await manager.find(SourcePolicy, { select: { duplicateGroupId: true }, where: { id: In(sourceIds) } });
        for (const end of ends) if (end.duplicateGroupId) groupIds.add(end.duplicateGroupId);
      }
    } else {
      groupIds.add(target.groupId);
    }

    // 원본 → 대기 후보 → 승인본 → 구성원 사이의 관계 → 그룹 순으로 잠금
    const originals = await manager.createQueryBuilder(SourcePolicy, 's')
      .select(['s.id', 's.contentHash', 's.duplicateGroupId', 's.duplicateHidden'])
      .where('s.id = ANY(:sourceIds) OR s.duplicateGroupId = ANY(:groups)', { sourceIds, groups: [...groupIds] })
      .orderBy('s.id', 'ASC').setLock('pessimistic_write').getMany();
    const ids = originals.map((row) => row.id);
    await manager.createQueryBuilder(PolicyReview, 'r').select('r.id')
      .where("r.sourcePolicyId = ANY(:ids) AND r.status = 'PENDING'", { ids })
      .orderBy('r.id', 'ASC').setLock('pessimistic_write').getRawMany();
    const published = await manager.createQueryBuilder(Policy, 'p')
      .innerJoin(SourcePolicy, 's', 's.source = p.source AND s.externalId = p.externalId')
      .select('s.id', 'id').addSelect('p.contentHash', 'hash').where('s.id = ANY(:ids)', { ids })
      .orderBy('p.id', 'ASC').setLock('pessimistic_write', undefined, ['p']).getRawMany<{ id: string; hash: string }>();
    const relations = await manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .where('pair.leftSourcePolicyId = ANY(:ids) AND pair.rightSourcePolicyId = ANY(:ids)', { ids })
      .orderBy('pair.id', 'ASC').setLock('pessimistic_write').getMany();
    const groups = await manager.createQueryBuilder(PolicyDuplicateGroup, 'g')
      .where('g.id = ANY(:groups)', { groups: [...groupIds] })
      .orderBy('g.id', 'ASC').setLock('pessimistic_write').getMany();
    const hashes = new Map(published.map(({ id, hash }) => [id, hash]));
    const members: DuplicateMember[] = originals.map((row) => ({ ...row, publishedHash: hashes.get(row.id) ?? null }));
    return { members, relations, groups };
  }

  /** 변경된 쌍의 판단과 이력을 한 묶음으로 저장 */
  async saveRelations(manager: EntityManager, rows: PolicyDuplicateRelation[]) {
    if (!rows.length) return;
    // 해제된 원본과 연결된 여러 쌍의 이력은 각자 다르므로 UUID로 변경값을 연결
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

  /** 새 그룹을 먼저 만들고 원본의 소속과 숨김을 변경한 뒤 커밋 시 대표 외래 키 검사 */
  async saveGroups(manager: EntityManager, groups: PolicyDuplicateGroup[], members: DuplicateMember[]) {
    const repository = manager.getRepository<Omit<PolicyDuplicateGroup, 'history'> & { history: unknown }>(PolicyDuplicateGroup);
    for (const group of groups) {
      const { id, revision, status, representativeSourcePolicyId, pendingRepresentativeContentHash, history } = group;
      const values = { revision, status, representativeSourcePolicyId, pendingRepresentativeContentHash, history };
      if (revision === 1) await repository.insert({ id, ...values });
      else {
        const result = await repository.update(id, values);
        if (result.affected !== 1) throw new Error('중복 그룹을 갱신할 수 없습니다.');
      }
    }
    // 편집 뒤에는 한 활성 그룹의 공개/숨김과 소속 해제, 최대 세 종류만 저장
    const originals = manager.getRepository<Pick<SourcePolicy, 'id' | 'duplicateGroupId' | 'duplicateHidden'>>(SourcePolicy);
    const active = groups.find((group) => group.status === 'ACTIVE');
    for (const duplicateGroupId of active ? [active.id, null] : [null]) {
      for (const duplicateHidden of [false, true]) {
        const ids = members.filter((m) => m.duplicateGroupId === duplicateGroupId && m.duplicateHidden === duplicateHidden)
          .map((m) => m.id);
        if (!ids.length) continue;
        const result = await originals.update({ id: In(ids) }, { duplicateGroupId, duplicateHidden });
        if (result.affected !== ids.length) throw new Error('그룹 구성원 저장 건수가 일치하지 않습니다.');
      }
    }
  }
}
