import type { CommonRegion } from '../../ingestion/normalization/policy-common-v1';
import type { PolicyDuplicateRelation } from '../entities/policy-duplicate-relation.entity';
import { PolicyDuplicateGroup } from '../entities/policy-duplicate-group.entity';
import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { ENVIRONMENT } from '../../../common/environment';
import type { Environment } from '../../../common/environment';
import type { AdminReviewQuery, ReviewClassification, ReviewListItem, SupersededReason } from '@youth-kkultong/shared';
import { PolicyReview } from '../entities/policy-review.entity';
import { SourcePolicy } from '../entities/source-policy.entity';
import { Policy } from '../entities/policy.entity';

/** 목록의 시각은 DB의 Date로 받고 서비스에서 ISO 문자열로 변환 */
export type PolicyReviewListRow = Omit<ReviewListItem, 'createdAt' | 'closedAt' | 'duplicateSummary' | 'qualityWarningCount' | keyof ReviewClassification> & {
  groupId: string | null;
  representativeId: string | null;
  representativeTitle: string | null;
  createdAt: Date;
  closedAt: Date | null;
};

/** 대기와 이력의 중요도를 계산하는 데 필요한 당시 기준본과 변경본 */
export type PolicyReviewSnapshotListRow = PolicyReviewListRow & Pick<PolicyReview, 'rawSnapshot' | 'baseRawSnapshot'> & {
  version: string;
  regions: CommonRegion[] | null;
  pairs: (Pick<PolicyDuplicateRelation, 'decision' | 'needsReview' | 'isCandidate'> & {
    sameGroup: boolean; groupNeedsReview: boolean;
  })[] | null;
};

/** 새 대기 후보에 저장할 원본과 공개 기준본 스냅샷 */
export type PendingReviewInsert = Pick<PolicyReview,
  'sourcePolicyId' | 'kind' | 'contentHash' | 'rawSnapshot' | 'basePolicyId' | 'baseContentHash' | 'baseRawSnapshot' | 'categories'
>;

/** 기존 대기를 대체할 (검수 ID + 대체 사유) */
export interface SupersededReviewInput {
  id: string;
  reason: SupersededReason;
}

/** 검수 목록과 상세 조회 및 전달받은 트랜잭션에서 후보 묶음 저장을 담당 */
@Injectable()
export class PolicyReviewRepository {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** 스냅샷을 제외한 후보 상태와 처리 정보를 한 SELECT로 조회 */
  findBatchStatus(manager: EntityManager, ids: string[]) {
    return manager.getRepository(PolicyReview).find({
      select: {
        id: true, status: true, contentHash: true, baseContentHash: true,
        reviewedBy: true, closedAt: true, rejectionReason: true, supersededReason: true,
      },
      where: { id: In(ids) },
    });
  }

  /** 필터에 맞는 건수 및 목록 조회 */
  async findReviewList(manager: EntityManager, input: AdminReviewQuery): Promise<{
    rows: PolicyReviewSnapshotListRow[]; total: number;
  }> {
    const { page = 1, limit = 20, status = 'PENDING' } = input;
    const query = this.createReviewListQuery(manager, input);

    // 기존 HTTP 목록과 처리 이력의 건수 조회 및 페이지 계약을 유지
    const total = await query.getCount();
    const rows = await query.addSelect('review.rawSnapshot', 'rawSnapshot')
      .addSelect('review.baseRawSnapshot', 'baseRawSnapshot')
      .orderBy(status === 'PROCESSED' ? 'review.closedAt' : 'review.createdAt', 'DESC')
      .addOrderBy('review.id', 'ASC').offset((page - 1) * limit).limit(limit)
      .getRawMany<PolicyReviewSnapshotListRow>();
    return { rows, total };
  }

  /** 조건에 맞는 대기(Pending)의 메타정보와 두 스냅샷을 한 SELECT로 전체 조회 */
  async findPendingReviewList(
    manager: EntityManager,
    input: AdminReviewQuery,
  ): Promise<PolicyReviewSnapshotListRow[]> {
    return this.createReviewListQuery(manager, { ...input, status: 'PENDING' })
      .addSelect('review.rawSnapshot', 'rawSnapshot')
      .addSelect('review.baseRawSnapshot', 'baseRawSnapshot')
      .getRawMany<PolicyReviewSnapshotListRow>();
  }

  /** 기존 목록과 전체 대기 조회가 공유하는 제목 검색 및 경량 메타정보 쿼리 생성 */
  private createReviewListQuery(manager: EntityManager, input: AdminReviewQuery) {
    const { status = 'PENDING', kind, sourcePolicyId, keyword } = input;
    const query = manager.getRepository(PolicyReview).createQueryBuilder('review')
      .innerJoin(SourcePolicy, 'source', 'source.id = review.sourcePolicyId')
      .leftJoin(PolicyDuplicateGroup, 'membership', 'membership.id = source.duplicateGroupId')
      .leftJoin(SourcePolicy, 'representative', 'representative.id = membership.representativeSourcePolicyId');
    // 이력 검색은 현재 제목이 달라져도 검수 당시의 원문을 사용
    const title = `CASE WHEN source.source = 'gov24' THEN btrim(review.rawSnapshot #>> '{serviceList,서비스명}')
      ELSE review.rawSnapshot ->> 'plcyNm' END`;

    // 종료된 3가지(승인·거절·대체) 상태를 조회 or 지정한 한가지 상태만 조회
    if (status === 'PROCESSED') {
      query.where('review.status <> :pending', { pending: 'PENDING' });
    } else {
      query.where('review.status = :status', { status });
    }
    if (input.source) query.andWhere('source.source = :source', { source: input.source });
    if (input.category) query.andWhere('review.categories @> ARRAY[:category]::text[]', { category: input.category });
    if (input.duplicateGroupId) query.andWhere('source.duplicateGroupId = :groupId', { groupId: input.duplicateGroupId });
    if (kind) query.andWhere('review.kind = :kind', { kind });
    if (sourcePolicyId) query.andWhere('review.sourcePolicyId = :sourcePolicyId', { sourcePolicyId });
    if (keyword) {
      // LIKE의 와일드카드와 이스케이프 문자를 먼저 보호해 검색어 자체를 부분 검색
      const escaped = keyword.replace(/[\\%_]/g, '\\$&');
      query.andWhere(`${title} ILIKE :keyword ESCAPE '\\'`, { keyword: `%${escaped}%` });
    }

    // 쌍마다 양쪽 원본에 필요한 판정값만 묶어 원문이 관계 수만큼 반복되는 일을 방지
    const schema = manager.dataSource.driver.escape(manager.getRepository(PolicyReview).metadata.schema ?? 'public');
    query.leftJoin(`(
      SELECT member.id, jsonb_agg(jsonb_build_object(
        'decision', pair.decision, 'needsReview', pair.needs_review, 'isCandidate', pair.is_candidate,
        'sameGroup', member.duplicate_group_id IS NOT NULL AND member.duplicate_group_id = other.duplicate_group_id,
        'groupNeedsReview', recheck.group_id IS NOT NULL
      )) AS pairs
      FROM ${schema}.policy_duplicate_relations pair
      CROSS JOIN LATERAL (VALUES (pair.left_source_policy_id, pair.right_source_policy_id),
                                 (pair.right_source_policy_id, pair.left_source_policy_id)) sides(id, other_id)
      JOIN ${schema}.source_policies member ON member.id = sides.id
      JOIN ${schema}.source_policies other ON other.id = sides.other_id
      LEFT JOIN (
        SELECT DISTINCT s.duplicate_group_id AS group_id
        FROM ${schema}.policy_duplicate_relations r
        JOIN ${schema}.source_policies s ON s.id = r.left_source_policy_id
        WHERE r.decision = 'SAME' AND r.needs_review
      ) recheck ON recheck.group_id = member.duplicate_group_id
      GROUP BY member.id
    )`, 'relations', 'relations.id = source.id');

    // 한 조회에서 지역표를 첫 행에만 담아 후보 수만큼 중복 전송되는 것을 방지
    const historyOrder = status === 'PROCESSED' ? 'review.closedAt' : 'review.createdAt';
    const order = status === 'PENDING' ? '' : `ORDER BY ${historyOrder} DESC, review.id ASC`;
    const first = status === 'PENDING' ? 1 : ((input.page ?? 1) - 1) * (input.limit ?? 20) + 1;
    const regions = `CASE WHEN row_number() OVER (${order}) = :first THEN (
      SELECT jsonb_agg(jsonb_build_object('code', code, 'name', name, 'parentCode', parent_code, 'isActive', true) ORDER BY code)
      FROM ${schema}.regions WHERE is_active
    ) END`;
    query.setParameter('first', first);

    // 분류용 스냅샷은 각 조회 경로에서 추가하고 여기서는 공통 목록 메타정보를 선택
    return query.select('review.id', 'id')
      .addSelect('review.xmin::text', 'version')
      .addSelect(regions, 'regions').addSelect('relations.pairs', 'pairs')
      .addSelect('review.sourcePolicyId', 'sourcePolicyId')
      .addSelect('source.source', 'source').addSelect('source.externalId', 'externalId')
      .addSelect(title, 'title').addSelect('review.categories', 'categories')
      .addSelect('source.duplicateGroupId', 'groupId')
      .addSelect('representative.id', 'representativeId').addSelect('representative.title', 'representativeTitle')
      .addSelect('review.kind', 'kind').addSelect('review.status', 'status')
      .addSelect('review.contentHash', 'contentHash').addSelect('review.baseContentHash', 'baseContentHash')
      .addSelect('review.createdAt', 'createdAt').addSelect('review.closedAt', 'closedAt')
      .addSelect('review.reviewedBy', 'reviewedBy').addSelect('review.rejectionReason', 'rejectionReason')
      .addSelect('review.supersededReason', 'supersededReason');
  }

  /** 상세 비교에 필요한 후보와 원본 및 현재 공개본과 최신 대기를 같은 트랜잭션에서 조회 */
  async findReviewDetail(manager: EntityManager, id: string) {
    this.requireTransaction(manager);

    const review = await manager.getRepository(PolicyReview).findOneBy({ id });
    if (!review) return null;

    const sourcePolicy = await manager.getRepository(SourcePolicy).findOneOrFail({
      select: { id: true, source: true, externalId: true, contentHash: true, rawJson: true, lastCollectedAt: true, missingCount: true },
      where: { id: review.sourcePolicyId },
    });
    const publicPolicy = await manager.getRepository(Policy).findOne({
      select: { id: true, contentHash: true, rawJson: true },
      where: { source: sourcePolicy.source, externalId: sourcePolicy.externalId },
    });
    const latestPending = await manager.getRepository(PolicyReview).findOne({
      select: { id: true }, where: { sourcePolicyId: sourcePolicy.id, status: 'PENDING' },
    });
    return { review, sourcePolicy, publicPolicy, latestPendingReviewId: latestPending?.id ?? null };
  }

  /** 원본 ID를 먼저 찾고 원본, 후보, 현재 공개본 순서로 잠가 처리할 최신 상태 조회 */
  async findReviewForUpdate(manager: EntityManager, id: string) {
    this.requireTransaction(manager);

    // 후보를 먼저 잠그면 수집의 원본 잠금과 순서가 엇갈리므로 식별자만 일반 조회
    const reference = await manager.getRepository(PolicyReview).findOne({
      select: { sourcePolicyId: true }, where: { id },
    });
    if (!reference) return null;

    // 대표를 승인할 때 기존 공개 구성원도 숨길 수 있어 그룹 전체를 같은 순서로 잠금
    const originals = manager.getRepository(SourcePolicy);
    const { duplicateGroupId } = await originals.findOneOrFail({
      select: { id: true, duplicateGroupId: true }, where: { id: reference.sourcePolicyId },
    });
    const query = originals.createQueryBuilder('s').where('s.id = :id', { id: reference.sourcePolicyId });
    if (duplicateGroupId) query.orWhere('s.duplicateGroupId = :duplicateGroupId', { duplicateGroupId });
    const members = await query.orderBy('s.id', 'ASC').setLock('pessimistic_write').getMany();
    const sourcePolicy = members.find((member) => member.id === reference.sourcePolicyId);
    if (!sourcePolicy || sourcePolicy.duplicateGroupId !== duplicateGroupId) throw new Error('원본의 그룹이 변경되었습니다.');
    const review = await manager.getRepository(PolicyReview).findOne({
      where: { id }, lock: { mode: 'pessimistic_write' },
    });
    if (!review) return null;

    // 현재 공개본은 출처와 외부 ID로 찾아 신규 후보에 이미 공개본이 생긴 경우도 확인
    const publicPolicy = await manager.getRepository(Policy).findOne({
      where: { source: sourcePolicy.source, externalId: sourcePolicy.externalId },
      lock: { mode: 'pessimistic_write' },
    });
    return { review, sourcePolicy, publicPolicy, members };
  }

  /** 관계 잠금 후 대표와 전환을 기다리는 정확한 버전을 다시 확인 */
  async lockGroup(manager: EntityManager, id: string) {
    return manager.getRepository(PolicyDuplicateGroup).findOneOrFail({
      where: { id, status: 'ACTIVE' }, lock: { mode: 'pessimistic_write' },
    });
  }

  /** 대기 대표가 대체된 뒤 처음 승인된 버전은 다음 대표 지정까지 목록에서 숨김 */
  async hideNewMember(manager: EntityManager, id: string) {
    const result = await manager.getRepository(SourcePolicy).update(id, { duplicateHidden: true });
    if (result.affected !== 1) throw new Error('목록에서 숨길 구성원을 찾지 못했습니다.');
  }

  /** 지정한 버전이 승인되면 그룹 버전과 목록 노출을 승인 트랜잭션 안에서 함께 변경 */
  async publishRepresentative(manager: EntityManager, group: PolicyDuplicateGroup, members: SourcePolicy[]) {
    const result = await manager.getRepository(PolicyDuplicateGroup).update(
      { id: group.id, revision: group.revision },
      { pendingRepresentativeContentHash: null, revision: group.revision + 1 },
    );
    if (result.affected !== 1) throw new Error('대표를 전환할 그룹의 버전이 변경되었습니다.');
    for (const hidden of [false, true]) {
      const ids = members.filter((member) => (member.id !== group.representativeSourcePolicyId) === hidden
        && member.duplicateHidden !== hidden).map((member) => member.id);
      if (ids.length === 0) continue;
      const changed = await manager.getRepository(SourcePolicy).update(
        { id: In(ids), duplicateGroupId: group.id }, { duplicateHidden: hidden },
      );
      if (changed.affected !== ids.length) throw new Error('대표를 전환할 구성원이 변경되었습니다.');
    }
  }

  /** 대기 상태의 후보의 (상태 / 처리자 / 종료 시각) 저장 */
  async approvePendingReview(
    manager: EntityManager,
    id: string, reviewedBy: string,
    closedAt: Date
  ): Promise<void> {
    this.requireTransaction(manager);
    const result = await manager.getRepository(PolicyReview).update(
      { id, status: 'PENDING' }, // 조건(where)
      { status: 'APPROVED', reviewedBy, closedAt } // 변경할 값(set)
    );
    if (result.affected !== 1) throw new Error('승인할 검수 후보가 없거나 이미 종료되었습니다.');
  }

  /** 잠근 대기 후보에 거절 사유와 처리자 및 종료 시각 저장 */
  async rejectPendingReview(
    manager: EntityManager,
    id: string,
    reviewedBy: string,
    reason: string,
    closedAt: Date,
  ): Promise<void> {
    this.requireTransaction(manager);
    // 대기 상태에만 처리 정보를 기록해 이미 끝난 이력을 보호
    const result = await manager.getRepository(PolicyReview).update({ id, status: 'PENDING' }, {
      status: 'REJECTED', reviewedBy, rejectionReason: reason, closedAt,
    });
    if (result.affected !== 1) throw new Error('거절할 검수 후보가 없거나 이미 종료되었습니다.');
  }

  /** 여러 원본의 대기 후보를 묶음으로 조회 */
  async findPendingReviews(manager: EntityManager, sourcePolicyIds: readonly string[]): Promise<PolicyReview[]> {
    this.requireTransaction(manager);
    const ids = [...new Set(sourcePolicyIds)];
    const result: PolicyReview[] = [];
    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      // 원본마다 조회하는 대신 묶음에 포함된 모든 원본의 대기를 함께 조회
      result.push(...await manager.getRepository(PolicyReview).find({
        where: { sourcePolicyId: In(ids.slice(offset, offset + batchSize)), status: 'PENDING' },
        order: { sourcePolicyId: 'ASC', id: 'ASC' },
      }));
    }
    return result;
  }

  /** 여러 원본에서 거절된 내용 해시를 중복 없이 묶음 조회 */
  async findRejectedHashes(manager: EntityManager, sourcePolicyIds: readonly string[]): Promise<Pick<PolicyReview, 'sourcePolicyId' | 'contentHash'>[]> {
    this.requireTransaction(manager);
    const ids = [...new Set(sourcePolicyIds)];
    const result: Pick<PolicyReview, 'sourcePolicyId' | 'contentHash'>[] = [];
    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      // 거절 여부 판단에 필요한 원본 ID와 해시만 가져와 과거 스냅샷 전송량을 줄임
      result.push(...await manager.getRepository(PolicyReview).createQueryBuilder('review')
        .select('review.sourcePolicyId', 'sourcePolicyId')
        .addSelect('review.contentHash', 'contentHash')
        .distinct(true)
        .where('review.sourcePolicyId IN (:...ids)', { ids: ids.slice(offset, offset + batchSize) })
        .andWhere('review.status = :status', { status: 'REJECTED' })
        .getRawMany<Pick<PolicyReview, 'sourcePolicyId' | 'contentHash'>>());
    }
    return result;
  }

  /** 기존 대기를 사유(reason)별로 묶어 대체 상태, 종료 시각을 갱신 */
  async supersedePendingReviews(
    manager: EntityManager,
    reviews: readonly SupersededReviewInput[],
    closedAt: Date,
  ): Promise<void> {
    this.requireTransaction(manager);

    const groups = new Map<SupersededReason, string[]>();
    for (const review of reviews) {
      const ids = groups.get(review.reason) ?? [];
      ids.push(review.id);
      groups.set(review.reason, ids);
    }

    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (const [reason, ids] of groups) {
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batch = ids.slice(offset, offset + batchSize);
        // 대기(pending) 상태인 행에만 대체 정보를 기록해 이미 종료된 이력을 보호
        const result = await manager.getRepository(PolicyReview).createQueryBuilder().update()
          .set({ status: 'SUPERSEDED', supersededReason: reason, closedAt })
          .where({ id: In(batch), status: 'PENDING' })
          .execute();
        if (result.affected !== batch.length) throw new Error('대체할 검수 후보가 없거나 이미 종료되었습니다.');
      }
    }
  }

  /** 검증된 스냅샷을 새 대기 후보로 추가 */
  async insertPendingReviews(manager: EntityManager, reviews: readonly PendingReviewInsert[]): Promise<void> {
    this.requireTransaction(manager);

    const batchSize = this.environment.POLICY_IMPORT_BATCH_SIZE;
    for (let offset = 0; offset < reviews.length; offset += batchSize) {
      const batch = reviews.slice(offset, offset + batchSize);
      const query = manager.getRepository(PolicyReview).createQueryBuilder().insert();
      const rows = batch.map((review, index) => {
        // 스냅샷을 JSON 매개변수로 전달. 신규 후보의 빈 기준본은 NULL로 저장
        query.setParameters({
          [`raw${index}`]: JSON.stringify(review.rawSnapshot),
          [`base${index}`]: review.baseRawSnapshot === null ? null : JSON.stringify(review.baseRawSnapshot),
        });

        return {
          sourcePolicyId: review.sourcePolicyId, kind: review.kind, contentHash: review.contentHash, categories: review.categories,
          basePolicyId: review.basePolicyId, baseContentHash: review.baseContentHash,
          rawSnapshot: () => `CAST(:raw${index} AS jsonb)`,
          baseRawSnapshot: () => `CAST(:base${index} AS jsonb)`,
          status: 'PENDING' as const, reviewedBy: null, rejectionReason: null, supersededReason: null, closedAt: null,
        };
      });
      await query.values(rows).updateEntity(false).execute();
    }
  }

  /** 조회와 저장에 사용할 DB 관리자의 트랜잭션 상태를 확인 */
  private requireTransaction(manager: EntityManager): void {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('검수 후보 조회와 저장에는 진행 중인 트랜잭션 관리자가 필요합니다.');
    }
  }
}
