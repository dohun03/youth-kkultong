import { normalizePolicyTitleV1 } from '../../../src/modules/ingestion/normalization/policy-common-v1';
import { randomUUID } from 'node:crypto';
import type { ReviewImportance, ReviewKind, ReviewStatus } from '@youth-kkultong/shared';
import type { DataSource } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import { Policy } from '../../../src/modules/policies/entities/policy.entity';
import { PolicyReview } from '../../../src/modules/policies/entities/policy-review.entity';
import { SourcePolicy } from '../../../src/modules/policies/entities/source-policy.entity';
import { PolicyRepository } from '../../../src/modules/policies/repositories/policy.repository';
import { PolicyReviewRepository } from '../../../src/modules/policies/repositories/policy-review.repository';
import { PolicyReviewsReadService } from '../../../src/modules/policies/services/reviews/policy-reviews-read.service';
import { createYouthCenterPolicyContentHash } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.hash';
import { transformYouthCenterPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import { clearPolicyTables } from '../../helpers/policy-collection';

/** 실제 PostgreSQL에서 전체 대기 분류, 정렬과 마지막 페이지 분리를 검증 */
describe('전체 검수 대기 조회 (T3-09~11)', () => {
  const schema = `mvp3_step3_test_${randomUUID().replaceAll('-', '')}`;
  const environment = loadEnvironment();
  let admin: DataSource;
  let connection: DataSource;
  let repository: PolicyReviewRepository;
  let service: PolicyReviewsReadService;
  let schemaCreated = false;

  beforeAll(async () => {
    admin = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    connection = createDataSource(environment).setOptions({ schema,
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
    await connection.initialize();
    await connection.runMigrations();
    repository = new PolicyReviewRepository(environment);
    service = new PolicyReviewsReadService(connection, repository);
  });

  beforeEach(async () => clearPolicyTables(connection));
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (connection?.isInitialized) await connection.destroy(); }
    finally {
      try { if (schemaCreated && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { if (admin?.isInitialized) await admin.destroy(); }
    }
  });

  /** 시간 순서를 분 단위로 고정해 후보 생성 시각과 중요도 순서가 엇갈리도록 준비 */
  function at(minute: number): Date {
    return new Date(Date.UTC(2026, 10, 1, 0, minute));
  }

  /** 실제 해시와 외래키 및 상태 제약을 만족하는 원본, 공개본과 후보 생성 */
  async function seed(options: {
    id?: string; kind?: ReviewKind; importance?: ReviewImportance; status?: ReviewStatus;
    title?: string; minute?: number; unknown?: boolean;
  } = {}): Promise<PolicyReview> {
    const externalId = randomUUID();
    const kind = options.kind ?? 'CHANGED';
    const base = { plcyNo: externalId, plcyNm: options.title ?? '검수 정책',
      plcySprtCn: '기존 혜택', plcyExplnCn: '기존 설명', plcyKywdNm: '기존 키워드', inqCnt: '1' };
    const field = options.unknown ? 'unknownField' : {
      HIGH: 'plcySprtCn', NORMAL: 'plcyExplnCn', LOW: 'plcyKywdNm',
    }[options.importance ?? 'HIGH'];
    const target = { ...base, [field]: '변경 내용', inqCnt: '99' };
    let published: Policy | null = null;
    if (kind === 'CHANGED') {
      await new PolicyRepository().upsertPolicies(connection.manager, [{
        ...transformYouthCenterPolicy(base), contentHash: createYouthCenterPolicyContentHash(base),
      }]);
      published = await connection.getRepository(Policy).findOneByOrFail({ externalId });
    }
    const source = await connection.getRepository(SourcePolicy).save({
      source: 'youthcenter', externalId, title: target.plcyNm, normalizedTitle: normalizePolicyTitleV1(target.plcyNm), rawJson: target,
      contentHash: createYouthCenterPolicyContentHash(target), viewCount: 99,
      firstCollectedAt: at(0), lastCollectedAt: at(0), missingCount: 0, lastCollectionResult: 'NEW',
    });
    const status = options.status ?? 'PENDING';
    return connection.getRepository(PolicyReview).save({
      id: options.id, kind, status, sourcePolicyId: source.id,
      rawSnapshot: target, contentHash: source.contentHash,
      basePolicyId: published?.id ?? null, baseContentHash: published?.contentHash ?? null,
      baseRawSnapshot: published ? base : null, createdAt: at(options.minute ?? 0),
      closedAt: status === 'PENDING' ? null : at(60),
      reviewedBy: status === 'APPROVED' || status === 'REJECTED' ? 'test-reviewer' : null,
      rejectionReason: status === 'REJECTED' ? '검수 사유' : null,
      supersededReason: status === 'SUPERSEDED' ? 'SOURCE_CHANGED' : null,
    });
  }

  it('기본 중요도순은 중요 변경, 신규, 일반과 경미 순이며 같은 등급은 오래된 순이다', async () => {
    const low = await seed({ importance: 'LOW', minute: 0 });
    const normal = await seed({ importance: 'NORMAL', minute: 1 });
    const newerHigh = await seed({ minute: 5 });
    const olderHigh = await seed({ minute: 3 });
    const newly = await seed({ kind: 'NEW', minute: 2 });
    const result = await service.findPendingList({});
    expect(result.items.map(({ id }) => id)).toEqual([olderHigh.id, newerHigh.id, newly.id, normal.id, low.id]);
    expect(result.items.map(({ importance }) => importance)).toEqual(['HIGH', 'HIGH', null, 'NORMAL', 'LOW']);
    expect(result.pagination).toEqual({ page: 1, limit: 20, total: 5, totalPages: 1 });
  });

  it.each(['IMPORTANCE', 'OLDEST', 'NEWEST'] as const)('%s에서 생성 시각이 같으면 UUID 오름차순으로 고정한다', async (sort) => {
    const ids = [3, 1, 2].map((id) => `00000000-0000-4000-a000-${String(id).padStart(12, '0')}`);
    for (const id of ids) await seed({ id });
    const result = await service.findPendingList({ sort });
    expect(result.items.map(({ id }) => id)).toEqual([...ids].sort());
  });

  it.each(['OLDEST', 'NEWEST'] as const)('%s는 중요도와 무관하게 전체 생성 시각으로 정렬한다', async (sort) => {
    const oldest = await seed({ importance: 'LOW', minute: 0 });
    const middle = await seed({ kind: 'NEW', minute: 1 });
    const newest = await seed({ minute: 2 });
    const result = await service.findPendingList({ sort });
    expect(result.items.map(({ id }) => id)).toEqual(sort === 'OLDEST'
      ? [oldest.id, middle.id, newest.id] : [newest.id, middle.id, oldest.id]);
  });

  it('세 번째 페이지에 있던 중요 후보도 전체 필터와 정렬 후 첫 페이지에 포함한다', async () => {
    for (let index = 0; index < 41; index++) await seed({ importance: 'LOW', minute: index + 1 });
    const high = await seed({ minute: 0 });
    const queries = jest.spyOn(connection.logger, 'logQuery');
    const first = await service.findPendingList({});
    expect(first.items[0].id).toBe(high.id);
    expect(first.items).toHaveLength(20);
    expect(first.pagination).toEqual({ page: 1, limit: 20, total: 42, totalPages: 3 });
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0][0]).not.toMatch(/\bCOUNT\(|\bLIMIT\b|\bOFFSET\b|FOR UPDATE|START TRANSACTION/);
    queries.mockClear();
    const filtered = await service.findPendingList({ importance: 'HIGH' });
    expect(filtered.items.map(({ id }) => id)).toEqual([high.id]);
    expect(filtered.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });
    expect(queries).toHaveBeenCalledTimes(1);
    const last = await service.findPendingList({ page: 3 });
    expect(last.items).toHaveLength(2);
    expect(new Set([...first.items, ...last.items].map(({ id }) => id)).size).toBe(22);
  });

  it.each(['HIGH', 'NORMAL', 'LOW'] as const)('중요도 %s는 일치하는 변경 후보만 반환한다', async (importance) => {
    const expected = await seed({ importance });
    await seed({ importance: importance === 'HIGH' ? 'LOW' : 'HIGH' });
    await seed({ kind: 'NEW' });
    expect((await service.findPendingList({ importance })).items.map(({ id }) => id)).toEqual([expected.id]);
  });

  it.each(['%', '_', '\\'] as const)('제목의 %s를 와일드카드 없이 검색하고 유형, 원본 ID와 중요도를 AND로 적용한다', async (symbol) => {
    const matched = await seed({ title: `청년 Aa${symbol}Bb 지원`, importance: 'NORMAL' });
    await seed({ title: '청년 Aa다른Bb 지원', importance: 'NORMAL' });
    await seed({ title: `청년 Aa${symbol}Bb 지원`, kind: 'NEW' });
    await seed({ title: `청년 Aa${symbol}Bb 지원`, importance: 'HIGH' });
    const query = { keyword: `aa${symbol}bb`, kind: 'CHANGED' as const, importance: 'NORMAL' as const };
    const result = await service.findPendingList(query);
    expect(result.items.map(({ id }) => id)).toEqual([matched.id]);
    expect(result.pagination.total).toBe(1);
    expect((await service.findPendingList({ ...query, sourcePolicyId: matched.sourcePolicyId })).items).toHaveLength(1);
    expect((await service.findPendingList({ ...query, sourcePolicyId: randomUUID() })).items).toEqual([]);
  });

  it('승인, 거절과 대체된 후보는 대기 조회에서 제외한다', async () => {
    const pending = await seed();
    for (const status of ['APPROVED', 'REJECTED', 'SUPERSEDED'] as const) await seed({ status });
    expect((await service.findPendingList({})).items.map(({ id }) => id)).toEqual([pending.id]);
  });

  it('후보 당시 제목과 미분류 정보를 반환하고 현재 원본과 공개본 및 원문은 응답에 섞지 않는다', async () => {
    const row = await seed({ title: '후보 당시 제목', unknown: true });
    await connection.getRepository(SourcePolicy).update(row.sourcePolicyId, { title: '최신 원본 제목' });
    await connection.getRepository(Policy).update(row.basePolicyId!, { title: '현재 공개 제목' });
    const result = await service.findPendingList({ keyword: '후보 당시' });
    expect(result.items[0]).toEqual({
      id: row.id, sourcePolicyId: row.sourcePolicyId, source: 'youthcenter', externalId: row.rawSnapshot.plcyNo,
      title: '후보 당시 제목', kind: 'CHANGED', status: 'PENDING', contentHash: row.contentHash,
      baseContentHash: row.baseContentHash, createdAt: at(0).toISOString(), closedAt: null,
      reviewedBy: null, rejectionReason: null, supersededReason: null,
      categories: [], duplicateSummary: { unresolvedCount: 0, relatedCount: 0 }, qualityWarningCount: 3,
      importance: 'HIGH', unclassifiedFields: ['unknownField'], classificationWarning: null,
    });
  });

  it('같은 전체 조회 자료에서 total과 페이지를 계산하고 조회 후의 새 후보는 다음 요청에 반영한다', async () => {
    const first = await seed();
    const select = repository.findPendingReviewList.bind(repository);
    jest.spyOn(repository, 'findPendingReviewList').mockImplementationOnce(async (manager, query) => {
      const rows = await select(manager, query);
      await seed();
      return rows;
    });
    const result = await service.findPendingList({});
    expect(result.items.map(({ id }) => id)).toEqual([first.id]);
    expect(result.pagination.total).toBe(1);
    expect((await service.findPendingList({})).pagination.total).toBe(2);
  });

  it('0건과 초과 페이지를 구분하고 처리 후 total과 마지막 페이지 감소를 반영한다', async () => {
    expect(await service.findPendingList({})).toEqual({ items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } });
    const rows: PolicyReview[] = [];
    for (let index = 0; index < 21; index++) rows.push(await seed({ kind: 'NEW', minute: index }));
    const last = await service.findPendingList({ page: 2 });
    expect(last.items.map(({ id }) => id)).toEqual([rows[20].id]);
    const beyond = await service.findPendingList({ page: 3 });
    expect(beyond).toEqual({ items: [], pagination: { page: 3, limit: 20, total: 21, totalPages: 2 } });
    await connection.getRepository(PolicyReview).update(rows[20].id, {
      status: 'REJECTED', reviewedBy: 'test-reviewer', closedAt: at(60), rejectionReason: '처리 후 감소',
    });
    expect(await service.findPendingList({ page: 2 })).toEqual({ items: [], pagination: { page: 2, limit: 20, total: 20, totalPages: 1 } });
  });

  it('내부 조회는 100건 페이지를 계산하고 모든 페이지를 합치면 중복이나 누락이 없다', async () => {
    for (let index = 0; index < 101; index++) await seed({ kind: 'NEW', minute: index });
    const first = await service.findPendingList({ limit: 100 });
    const second = await service.findPendingList({ limit: 100, page: 2 });
    expect(first.pagination).toEqual({ page: 1, limit: 100, total: 101, totalPages: 2 });
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(1);
    expect(new Set([...first.items, ...second.items].map(({ id }) => id)).size).toBe(101);
  });

  it('조회는 공개본과 원본 및 검수 행을 변경하지 않고 DB 오류를 숨기지 않는다', async () => {
    await seed();
    /** 같은 세 테이블의 전체 행을 고정 순서로 비교 */
    const state = () => Promise.all([Policy, SourcePolicy, PolicyReview].map((entity) =>
      connection.getRepository(entity).find({ order: { id: 'ASC' } })));
    const before = await state();
    await service.findPendingList({});
    expect(await state()).toEqual(before);
    jest.spyOn(repository, 'findPendingReviewList').mockRejectedValueOnce(new Error('조회 실패'));
    await expect(service.findPendingList({})).rejects.toThrow('조회 실패');
  });
});
