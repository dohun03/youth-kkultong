import { Injectable } from '@nestjs/common';
import type { DuplicateQuery, DuplicateSide, PolicySnapshot } from '@youth-kkultong/shared';
import type { EntityManager } from 'typeorm';
import { PolicyDuplicateGroup } from '../entities/policy-duplicate-group.entity';
import { PolicyDuplicateRelation } from '../entities/policy-duplicate-relation.entity';
import { PolicyReview } from '../entities/policy-review.entity';
import { Policy } from '../entities/policy.entity';
import { SourcePolicy } from '../entities/source-policy.entity';

/** 원본별 현재 공개 여부와 그룹 구성 조회에 사용할 정보 */
type MemberRow = DuplicateSide & { contentHash: string };
type SnapshotRow = MemberRow & {
  latestRaw: PolicySnapshot['raw'];
  publishedRaw: PolicySnapshot['raw'] | null;
  publishedHash: string | null;
};

/** 관리자 중복 검수에서 쌍과 구성원, 이력을 묶어서 조회 */
@Injectable()
export class DuplicateReviewRepository {
  /** 상세 조회에 필요한 관계 한 건과 양쪽 원본의 소속 그룹 ID를 함께 조회 */
  async findPairWithGroupIds(manager: EntityManager, id: string) {
    const { entities, raw } = await manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .innerJoin(SourcePolicy, 'leftPolicy', 'leftPolicy.id = pair.leftSourcePolicyId')
      .innerJoin(SourcePolicy, 'rightPolicy', 'rightPolicy.id = pair.rightSourcePolicyId')
      .addSelect('leftPolicy.duplicateGroupId', 'leftGroupId')
      .addSelect('rightPolicy.duplicateGroupId', 'rightGroupId')
      .where('pair.id = :id', { id })
      .getRawAndEntities<{ leftGroupId: string | null; rightGroupId: string | null }>();

    const [pair] = entities;
    if (!pair) return null;

    // 관계 엔티티에 없는 두 그룹 ID는 추가로 선택한 컬럼에서 추출
    const { leftGroupId, rightGroupId } = raw[0];
    const groupIds: string[] = [];
    if (leftGroupId) groupIds.push(leftGroupId);
    if (rightGroupId && rightGroupId !== leftGroupId) groupIds.push(rightGroupId);
    return { pair, groupIds };
  }

  /** 양쪽 중 같은 원본이 지정된 조건을 모두 충족하는 관계를 시간순으로 조회 */
  async pairs(manager: EntityManager, filter: DuplicateQuery) {
    const query = manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .select(['pair.id', 'pair.leftSourcePolicyId', 'pair.rightSourcePolicyId', 'pair.revision',
        'pair.decision', 'pair.needsReview', 'pair.isCandidate', 'pair.evidence', 'pair.updatedAt']);
    if (filter.source || filter.sourcePolicyId) {
      query.innerJoin(SourcePolicy, 's', 's.id IN (pair.leftSourcePolicyId, pair.rightSourcePolicyId)').distinct(true);
      if (filter.source) query.andWhere('s.source = :source', { source: filter.source });
      if (filter.sourcePolicyId) query.andWhere('s.id = :id', { id: filter.sourcePolicyId });
    }
    return query.orderBy('pair.updatedAt', 'DESC').addOrderBy('pair.id', 'ASC').getMany();
  }

  /** 내용 검수 대상에 연결된 관계를 한 번에 조회하고 승인할 때는 ID 순서로 잠금 */
  async reviewPairs(manager: EntityManager, ids: string[], lock: boolean) {
    if (!ids.length) return [];
    const query = manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .select(['pair.id', 'pair.leftSourcePolicyId', 'pair.rightSourcePolicyId', 'pair.revision',
        'pair.decision', 'pair.needsReview', 'pair.isCandidate', 'pair.evidence', 'pair.updatedAt'])
      .where('pair.leftSourcePolicyId = ANY(:ids) OR pair.rightSourcePolicyId = ANY(:ids)', { ids });
    if (lock) return query.orderBy('pair.id', 'ASC').setLock('pessimistic_write').getMany();
    return query.orderBy('pair.updatedAt', 'DESC').addOrderBy('pair.id', 'ASC').getMany();
  }

  /** 동일 정책으로 확정한 관계를 다시 검토해야 하는 그룹의 ID만 조회 */
  async findRecheckGroupIds(manager: EntityManager) {
    // 같은 그룹의 A-B가 재검수 중이면 미판정 후보 B-C도 대기(PENDING)로 표시
    // C로 검색하면 A-B가 목록에서 빠지므로 그룹 ID는 검색 조건과 별도로 조회
    const rows = await manager.createQueryBuilder(PolicyDuplicateRelation, 'pair')
      .innerJoin(SourcePolicy, 's', 's.id = pair.leftSourcePolicyId')
      .select('s.duplicateGroupId', 'id').distinct(true)
      .where("pair.decision = 'SAME' AND pair.needsReview AND s.duplicateGroupId IS NOT NULL")
      .getRawMany<{ id: string }>();
    return new Set(rows.map((row) => row.id));
  }

  /** 원본 UUID 순으로 공개 UUID와 대기 후보를 연결 */
  private members(manager: EntityManager) {
    return manager.createQueryBuilder(SourcePolicy, 's')
      .leftJoin(Policy, 'p', 'p.source = s.source AND p.externalId = s.externalId')
      .leftJoin(PolicyReview, 'r', "r.sourcePolicyId = s.id AND r.status = 'PENDING'")
      .select('s.id', 'sourcePolicyId').addSelect('s.source', 'source')
      .addSelect('s.externalId', 'externalId').addSelect('s.title', 'title')
      .addSelect('s.duplicateGroupId', 'groupId')
      .addSelect('p.id', 'policyId').addSelect('r.id', 'pendingReviewId').orderBy('s.id', 'ASC');
  }

  /** 목록은 원문을 읽지 않고 비교할 원본을 한 번에 조회 */
  async findPolicySummaries(manager: EntityManager, ids: string[]) {
    const rows = await this.members(manager).where('s.id = ANY(:ids)', { ids }).getRawMany<DuplicateSide>();
    return new Map(rows.map((row) => [row.sourcePolicyId, row]));
  }

  /** 비교 쌍과 기존 대표의 최신 원본, 승인본만 조회 */
  async snapshots(manager: EntityManager, ids: string[]) {
    const rows = await this.members(manager).where('s.id = ANY(:ids)', { ids })
      .addSelect('s.contentHash', 'contentHash').addSelect('s.rawJson', 'latestRaw').addSelect('p.rawJson', 'publishedRaw')
      .addSelect('p.contentHash', 'publishedHash').getRawMany<SnapshotRow>();
    return new Map(rows.map((row) => [row.sourcePolicyId, row]));
  }

  /** 한 쌍에 연결된 양쪽 그룹을 함께 조회 */
  async groups(manager: EntityManager, ids: string[]) {
    if (!ids.length) return [];
    const groups = await manager.createQueryBuilder(PolicyDuplicateGroup, 'g')
      .where('g.id = ANY(:ids)', { ids }).getMany();
    const members = await this.members(manager).addSelect('s.contentHash', 'contentHash')
      .where('s.duplicateGroupId = ANY(:ids)', { ids }).getRawMany<MemberRow>();
    return groups.map((group) => ({ ...group, members: members.filter((row) => row.groupId === group.id) }));
  }
}
