import { transformGov24CollectionPolicy } from '../../../src/modules/ingestion/sources/gov24/gov24-policy.transform';
import { seedMigratedPolicies } from '../../helpers/policy-collection';
import type { YouthCenterRawPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-response.schema';
import { randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';
import type { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import { transformYouthCenterCollectionPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import { Policy } from '../../../src/modules/policies/entities/policy.entity';
import { SourcePolicy } from '../../../src/modules/policies/entities/source-policy.entity';
import { PolicyReview } from '../../../src/modules/policies/entities/policy-review.entity';
import { PolicyRepository } from '../../../src/modules/policies/repositories/policy.repository';
import { SourcePolicyRepository } from '../../../src/modules/policies/repositories/source-policy.repository';
import { PolicyReviewRepository } from '../../../src/modules/policies/repositories/policy-review.repository';
import { PolicyReviewsWriteService } from '../../../src/modules/policies/services/reviews/policy-reviews-write.service';
import { PolicyCollectionWriteService } from '../../../src/modules/policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionSaveResult } from '../../../src/modules/policies/services/collection/policy-collection-write.service';
import type { PolicyCollectionInput } from '../../../src/modules/policies/types/policy-write.types';

const firstAt = new Date('2026-10-29T19:00:00.123Z');
const nextAt = new Date('2026-10-30T03:00:00.456Z');

/** 전체 수집과 변환, 해시 계산을 마친 저장 입력 생성 */
function incoming(externalId: string, title = '정책 A', views = '10') {
  const rawJson = { plcyNo: externalId, plcyNm: title, inqCnt: views, extra: { nested: [null, ' 원문 '] } };
  return transformYouthCenterCollectionPolicy(rawJson, new Map());
}

describe('전체 수집분의 원본과 검수 저장', () => {
  const schema = `mvp2_step10_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource;
  let connection: DataSource;
  let runner: QueryRunner;
  let sources: SourcePolicyRepository;
  let policies: PolicyRepository;
  let reviews: PolicyReviewRepository;
  let reviewWriter: PolicyReviewsWriteService;
  let service: PolicyCollectionWriteService;
  let schemaCreated = false;

  beforeAll(async () => {
    const environment = loadEnvironment();
    admin = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    connection = createDataSource(environment).setOptions({
      schema, entities: [Policy, SourcePolicy, PolicyReview],
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` },
    });
    await connection.initialize();
    await connection.runMigrations();
    // 실행 증거와 정책 저장이 같은 트랜잭션인지 확인할 격리 테스트 테이블
    await connection.query(`CREATE TABLE "${schema}".collection_evidence (id text PRIMARY KEY, result jsonb NOT NULL)`);
    const settings = { ...environment, POLICY_IMPORT_BATCH_SIZE: 200 };
    sources = new SourcePolicyRepository(settings);
    policies = new PolicyRepository();
    reviews = new PolicyReviewRepository(settings);
    reviewWriter = new PolicyReviewsWriteService(reviews);
    service = new PolicyCollectionWriteService(sources, policies, reviews, reviewWriter, settings);
  });

  beforeEach(async () => {
    // 테스트 스키마의 행만 외래키 순서에 맞춰 정리
    await connection.getRepository(PolicyReview).deleteAll();
    await connection.getRepository(SourcePolicy).deleteAll();
    await connection.getRepository(Policy).deleteAll();
    await connection.query(`DELETE FROM "${schema}".collection_evidence`);
    runner = connection.createQueryRunner();
    await runner.connect();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    try { if (runner?.isTransactionActive) await runner.rollbackTransaction(); }
    finally { if (runner && !runner.isReleased) await runner.release(); }
  });

  afterAll(async () => {
    try { if (connection?.isInitialized) await connection.destroy(); }
    finally {
      try { if (schemaCreated && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { if (admin?.isInitialized) await admin.destroy(); }
    }
  });

  /** 실제 수집 전 이관 상태와 같은 공개 정책과 초기 원본을 준비 */
  async function seedPublished(values: ReturnType<typeof incoming>[]): Promise<void> {
    await seedMigratedPolicies(connection, values.map(({ rawJson }) => rawJson as YouthCenterRawPolicy));
  }

  /** 세 테이블의 확정된 전체 행을 비교할 수 있도록 정렬 조회 */
  async function state() {
    return {
      sources: await connection.getRepository(SourcePolicy).find({ order: { externalId: 'ASC' } }),
      reviews: await connection.getRepository(PolicyReview).find({ order: { id: 'ASC' } }),
      policies: await connection.getRepository(Policy).find({ order: { externalId: 'ASC' } }),
    };
  }

  /** 온통청년의 정상 전체 수집을 저장 */
  async function save(values: readonly PolicyCollectionInput[], collectedAt = firstAt) {
    return service.runCollectionTransaction(runner, { source: 'youthcenter', policies: values, collectedAt });
  }

  it('정부24 목록 조회수만 달라지면 원문만 갱신하고 기존 검수 대기를 보존한다', async () => {
    const row = { 서비스ID: 'STEP7', 서비스명: '정부24 조회수 비교' };
    const collect = (views: number, collectedAt: Date) => service.runCollectionTransaction(runner, {
      source: 'gov24', collectedAt, policies: [transformGov24CollectionPolicy({
        serviceList: { ...row, 조회수: views }, serviceDetail: row, supportConditions: row,
      })],
    });
    expect(await collect(1, firstAt)).toMatchObject({ reviewCreatedCount: 1 });
    const before = await state();
    expect(await collect(2, nextAt)).toMatchObject({ counts: { UNCHANGED: 1 }, reviewCreatedCount: 0, reviewSupersededCount: 0 });
    const after = await state();
    expect(after.sources[0].rawJson).toMatchObject({ serviceList: { 조회수: 2 } });
    expect(after.reviews).toEqual(before.reviews);
    expect(after.reviews[0].rawSnapshot).toMatchObject({ serviceList: { 조회수: 1 } });
  });

  it('신규 수집은 원본과 NEW 대기를 생성하고 공개 정책을 만들지 않는다', async () => {
    const values = [incoming('new')];
    const before = structuredClone(values);
    expect(await save(values)).toEqual({ counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
      reviewCreatedCount: 1, reviewSupersededCount: 0 });
    const after = await state();
    expect(after.policies).toEqual([]);
    expect(after.sources[0]).toMatchObject({ externalId: 'new', firstCollectedAt: firstAt, lastCollectedAt: firstAt,
      missingCount: 0, lastCollectionResult: 'NEW' });
    expect(after.reviews[0]).toMatchObject({ sourcePolicyId: after.sources[0].id, kind: 'NEW', status: 'PENDING',
      contentHash: values[0].contentHash, rawSnapshot: values[0].rawJson, basePolicyId: null, baseRawSnapshot: null });
    expect(values).toEqual(before);
    expect(runner.isReleased).toBe(false);
    expect(runner.isTransactionActive).toBe(false);
  });

  it('변경 수집은 원본과 CHANGED 대기에 저장하고 기존 공개 본문과 UUID를 보존한다', async () => {
    await seedPublished([incoming('changed')]);
    const before = await state();
    const value = incoming('changed', '수집한 B', '99');
    expect(await save([value])).toEqual({ counts: { NEW: 0, CHANGED: 1, UNCHANGED: 0, MISSING: 0 },
      reviewCreatedCount: 1, reviewSupersededCount: 0 });
    const after = await state();
    expect(after.policies[0]).toEqual(before.policies[0]);
    expect(after.sources[0]).toMatchObject({ title: value.title, rawJson: value.rawJson, contentHash: value.contentHash });
    expect(after.reviews[0]).toMatchObject({ kind: 'CHANGED', basePolicyId: before.policies[0].id,
      baseContentHash: before.policies[0].contentHash, baseRawSnapshot: before.policies[0].rawJson,
      rawSnapshot: value.rawJson, contentHash: value.contentHash });
  });

  it.each(['99', '0', '해석 불가'])('이관 동일 자료의 조회수 %s는 공개 원문을 보존하고 실제 첫 수집 시각을 채운다', async (views) => {
    await seedPublished([incoming('same')]);
    const before = await state();
    const value = incoming('same', '정책 A', views);
    expect(await save([value])).toEqual({ counts: { NEW: 0, CHANGED: 0, UNCHANGED: 1, MISSING: 0 },
      reviewCreatedCount: 0, reviewSupersededCount: 0 });
    const after = await state();
    expect(after.policies[0]).toEqual(before.policies[0]);
    expect(after.sources[0]).toMatchObject({ firstCollectedAt: firstAt, lastCollectedAt: firstAt, rawJson: value.rawJson });
    expect(after.reviews).toEqual([]);
  });

  it('B를 반복 수집하면 대기와 스냅샷을 유지하고 C로 바뀌면 기존 대기를 대체한다', async () => {
    await seedPublished([incoming('policy')]);
    await save([incoming('policy', 'B')]);
    const first = await state();
    const repeated = await save([incoming('policy', 'B', '99')], nextAt);
    expect(repeated.reviewCreatedCount).toBe(0);
    expect((await state()).reviews).toEqual(first.reviews);
    expect((await state()).sources[0]).toMatchObject({ firstCollectedAt: firstAt, lastCollectedAt: nextAt });
    expect(await save([incoming('policy', 'C')], nextAt)).toMatchObject({ reviewCreatedCount: 1, reviewSupersededCount: 1 });
    const after = await state();
    expect(after.reviews.find(({ id }) => id === first.reviews[0].id)).toEqual({ ...first.reviews[0],
      status: 'SUPERSEDED', supersededReason: 'SOURCE_CHANGED', closedAt: expect.any(Date) });
    expect(after.reviews.filter(({ status }) => status === 'PENDING')).toHaveLength(1);
  });

  it('공개 A로 돌아오면 B 대기를 대체하고 새 대기를 만들지 않는다', async () => {
    await seedPublished([incoming('policy')]);
    await save([incoming('policy', 'B')]);
    expect(await save([incoming('policy')], nextAt)).toMatchObject({ reviewCreatedCount: 0, reviewSupersededCount: 1 });
    expect((await state()).reviews).toEqual([expect.objectContaining({ status: 'SUPERSEDED', supersededReason: 'MATCHES_PUBLIC' })]);
  });

  it('거절했던 내용의 동일 재수집은 원본을 갱신하고 공개본을 유지한다', async () => {
    await seedPublished([incoming('policy')]);
    await save([incoming('policy', 'B')]);
    await connection.getRepository(PolicyReview).update({ status: 'PENDING' }, {
      status: 'REJECTED', reviewedBy: 'test-admin', rejectionReason: '검수 거절', closedAt: firstAt,
    });
    const before = await state();
    expect(await save([incoming('policy', 'B', '99')], nextAt)).toMatchObject({
      counts: { UNCHANGED: 1 }, reviewCreatedCount: 0, reviewSupersededCount: 0,
    });
    const after = await state();
    expect(after.reviews).toEqual(before.reviews);
    expect(after.policies[0]).toEqual(before.policies[0]);
  });

  it('누락은 공개본과 검수 스냅샷, 원본 내용과 실제 수집 시각을 유지한다', async () => {
    await seedPublished([incoming('missing')]);
    await save([incoming('missing', 'B')]);
    const before = await state();
    expect(await save([], nextAt)).toEqual({ counts: { NEW: 0, CHANGED: 0, UNCHANGED: 0, MISSING: 1 },
      reviewCreatedCount: 0, reviewSupersededCount: 0 });
    const after = await state();
    expect(after.policies).toEqual(before.policies);
    expect(after.reviews).toEqual(before.reviews);
    expect(after.sources[0]).toEqual({ ...before.sources[0], missingCount: 1,
      lastCollectionResult: 'MISSING', updatedAt: expect.any(Date) });
    await save([], nextAt);
    expect((await state()).sources[0].missingCount).toBe(2);
    expect(await save([incoming('missing', 'B')], nextAt)).toMatchObject({ counts: { UNCHANGED: 1 }, reviewCreatedCount: 0 });
    expect((await state()).sources[0].missingCount).toBe(0);
    expect((await state()).reviews).toEqual(before.reviews);
  });

  it('정상 전체 0건은 미공개 원본과 아직 관찰되지 않은 이관 원본도 누락 처리한다', async () => {
    await seedPublished([incoming('unseen')]);
    await save([incoming('unpublished')]);
    const before = await state();
    const result = await save([], nextAt);
    expect(result.counts).toEqual({ NEW: 0, CHANGED: 0, UNCHANGED: 0, MISSING: 2 });
    const after = await state();
    expect(after.policies).toEqual(before.policies);
    expect(after.reviews).toEqual(before.reviews);
    expect(after.sources.find(({ externalId }) => externalId === 'unseen')).toMatchObject({
      firstCollectedAt: null, lastCollectedAt: null, missingCount: 2,
    });
  });

  it('원본 잠금 뒤에만 후보와 공개본을 읽고 모든 저장은 같은 관리자와 단일 트랜잭션을 사용한다', async () => {
    const sourceRead = jest.spyOn(sources, 'findBySourceForUpdate');
    const relatedReads = [jest.spyOn(policies, 'findPublicSnapshots'),
      jest.spyOn(reviews, 'findPendingReviews'), jest.spyOn(reviews, 'findRejectedHashes')];
    const writes = [jest.spyOn(sources, 'upsertCollectedPolicies'), jest.spyOn(sources, 'updateMissingPolicies'),
      jest.spyOn(reviewWriter, 'saveReviewChanges')];
    const query = jest.spyOn(runner, 'query');
    const pid = (await runner.query('SELECT pg_backend_pid() AS pid'))[0].pid;
    await save([incoming('new')]);
    // 공개본과 검수 정보의 첫 조회는 원본 잠금과 신규 UUID 재조회 이후에 실행
    for (const read of relatedReads) {
      expect(sourceRead.mock.invocationCallOrder[1]).toBeLessThan(read.mock.invocationCallOrder[0]);
    }
    for (const method of [sourceRead, ...relatedReads, ...writes]) {
      for (const [manager] of method.mock.calls) expect(manager).toBe(runner.manager);
    }
    expect(query.mock.calls.filter(([sql]) => sql === 'START TRANSACTION')).toHaveLength(1);
    expect(query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1);
    expect(query.mock.calls.some(([sql]) => sql.includes('SAVEPOINT'))).toBe(false);
    expect((await runner.query('SELECT pg_backend_pid() AS pid'))[0].pid).toBe(pid);
  });

  it('saveRunResult은 정책 저장과 같은 관리자에서 확정 예정 결과를 기록한다', async () => {
    const saveRunResult = jest.fn(async (manager: EntityManager, result: PolicyCollectionSaveResult) => {
      expect(manager).toBe(runner.manager);
      expect(manager.queryRunner?.isTransactionActive).toBe(true);
      expect(await manager.getRepository(SourcePolicy).count()).toBe(1);
      expect(await manager.getRepository(PolicyReview).count()).toBe(1);
      expect(result).toEqual({ counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
        reviewCreatedCount: 1, reviewSupersededCount: 0 });
      await manager.query(`INSERT INTO "${schema}".collection_evidence (id, result) VALUES ($1, $2)`,
        ['run-1', JSON.stringify(result)]);
    });
    const result = await service.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [incoming('new')],
      collectedAt: firstAt,
      saveRunResult,
    });
    expect(saveRunResult).toHaveBeenCalledTimes(1);
    expect((await connection.query(`SELECT result FROM "${schema}".collection_evidence WHERE id='run-1'`))[0].result)
      .toEqual(result);
    expect((await state()).sources).toHaveLength(1);
  });

  it('saveRunResult 오류는 원본, 검수와 실행 증거를 모두 취소한다', async () => {
    await seedPublished([incoming('existing')]);
    const before = await state();
    const failure = new Error('실행 증거 기록 실패');
    const saveRunResult = jest.fn(async (manager: EntityManager) => {
      await manager.query(`INSERT INTO "${schema}".collection_evidence (id, result) VALUES ($1, $2)`,
        ['run-1', '{}']);
      throw failure;
    });
    await expect(service.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [incoming('existing', '변경 B', '99'), incoming('new')],
      collectedAt: firstAt,
      saveRunResult,
    })).rejects.toBe(failure);
    expect(saveRunResult).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual(before);
    expect(await connection.query(`SELECT id FROM "${schema}".collection_evidence`)).toEqual([]);
    expect(runner.isTransactionActive).toBe(false);
  });

  it.each(['40P01', '40001'])('%s 재시도 때 saveRunResult을 다시 호출하고 성공한 시도의 증거만 확정한다', async (code) => {
    const conflict = new QueryFailedError('검증용 SQL', [], Object.assign(new Error('검증 충돌'), { code }));
    const saveRunResult = jest.fn(async (manager: EntityManager, result: PolicyCollectionSaveResult) => {
      await manager.query(`INSERT INTO "${schema}".collection_evidence (id, result) VALUES ($1, $2)`,
        ['run-1', JSON.stringify(result)]);
      if (saveRunResult.mock.calls.length === 1) throw conflict;
    });
    const attempts = jest.fn(async () => {});
    const result = await service.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [incoming('retry')],
      collectedAt: firstAt,
      onSaveAttempt: attempts,
      saveRunResult,
    });
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(saveRunResult).toHaveBeenCalledTimes(2);
    expect(saveRunResult.mock.calls.every(([manager]) => manager === runner.manager)).toBe(true);
    expect((await connection.query(`SELECT result FROM "${schema}".collection_evidence`))).toEqual([{ result }]);
    expect((await state()).sources).toHaveLength(1);
    expect((await state()).reviews).toHaveLength(1);
  });

  it('401건은 200개씩 묶어 조회하고 저장하며 원본마다 개별 조회하지 않는다', async () => {
    const values = Array.from({ length: 401 }, (_, i) => incoming(`policy-${i}`));
    const originals = jest.spyOn(sources, 'findBySourceForUpdate');
    const publicRead = jest.spyOn(policies, 'findPublicSnapshots');
    const query = jest.spyOn(runner, 'query');
    expect(await save(values)).toEqual({ counts: { NEW: 401, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
      reviewCreatedCount: 401, reviewSupersededCount: 0 });
    expect(originals).toHaveBeenCalledTimes(2);
    expect(publicRead.mock.calls.map(([, keys]) => keys.length)).toEqual([200, 200, 1]);
    const reads = query.mock.calls.map(([sql]) => sql.trimStart()).filter((sql) => /^(SELECT|WITH changed)/.test(sql));
    // 전역 잠금과 대기 설정 복원 2회, 원본과 후보 및 공개본 조회 11회, 후보와 공개본 잠금 2회
    // 현행 지역, 비교 원본, 기존 관계 각 1회, 제목 검색과 점수는 200/200/1건씩 각각 3회
    const titleReads = query.mock.calls.filter(([sql]) => sql.trimStart().startsWith('WITH changed'));
    expect(titleReads.map(([, params]) => Array.isArray(params) ? params[0]?.length : undefined)).toEqual([200, 200, 1]);
    expect(reads.filter((sql) => sql.startsWith('SELECT') && sql.includes('policy_duplicate_relations'))).toHaveLength(1);
    expect(reads.filter((sql) => sql.includes('public.similarity('))).toHaveLength(3);
    expect(reads).toHaveLength(24);
    const locks = reads.filter((sql) => sql.includes('FOR UPDATE'));
    expect(locks).toHaveLength(5);
    for (const [index, table] of ['source_policies', 'source_policies', 'policy_reviews', 'policies', 'policy_duplicate_relations'].entries()) {
      expect(locks[index]).toContain(`"${table}"`);
      expect(locks[index]).toMatch(/ORDER BY (?:"?\w+"?\."?id"?|"(?:review|policy)_id") ASC FOR UPDATE/);
    }
    expect((await state()).sources.every(({ firstCollectedAt, lastCollectedAt }) =>
      firstCollectedAt?.getTime() === firstAt.getTime() && lastCollectedAt?.getTime() === firstAt.getTime())).toBe(true);
  });

  it('세 번째 검수 묶음의 CHECK 실패는 원본과 누락, 후보 생성과 대체를 모두 취소한다', async () => {
    const values = Array.from({ length: 401 }, (_, i) => incoming(`policy-${i}`));
    await seedPublished([...values, incoming('missing')]);
    await save(values.map(({ externalId }) => incoming(externalId, '대기 B')));
    const before = await state();
    // 마지막 후보 묶음에서 실제 CHECK 위반을 일으켜 앞선 쓰기의 전체 취소를 확인
    await connection.query(`ALTER TABLE "${schema}".policy_reviews ADD CONSTRAINT step2_late_review_check
      CHECK (raw_snapshot->>'plcyNo' <> 'new')`);
    const query = jest.spyOn(runner, 'query');
    const starts = jest.spyOn(runner, 'startTransaction');
    const rollbacks = jest.spyOn(runner, 'rollbackTransaction');
    const commits = jest.spyOn(runner, 'commitTransaction');
    try {
      await expect(save([...values.map(({ externalId }) => incoming(externalId, '새 내용 C', '99')), incoming('new')], nextAt))
        .rejects.toMatchObject({ driverError: { code: '23514', constraint: 'step2_late_review_check' } });
      expect(query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO') && sql.includes('policy_reviews'))).toHaveLength(3);
      expect(starts).toHaveBeenCalledTimes(1);
      expect(rollbacks).toHaveBeenCalledTimes(1);
      expect(commits).not.toHaveBeenCalled();
      expect(await state()).toEqual(before);
      expect(runner.isTransactionActive).toBe(false);
      expect(runner.isReleased).toBe(false);
    } finally {
      await connection.query(`ALTER TABLE "${schema}".policy_reviews DROP CONSTRAINT step2_late_review_check`);
    }
  });

  it('후보 스냅샷 해시 오류도 먼저 저장한 신규 원본을 취소한다', async () => {
    await expect(save([{ ...incoming('bad-hash'), contentHash: 'a'.repeat(64) }])).rejects.toThrow('내용과 해시');
    expect(await state()).toEqual({ sources: [], reviews: [], policies: [] });
  });

  it.each(['중복', '다른 출처'])('%s 입력은 기존 원본의 누락 횟수도 변경하지 않는다', async (condition) => {
    await seedPublished([incoming('existing')]);
    const before = await state();
    const values = condition === '중복' ? [incoming('new'), incoming('new')] : [{ ...incoming('new'), source: 'other' }];
    await expect(save(values)).rejects.toThrow(condition === '중복' ? '중복' : '출처');
    expect(await state()).toEqual(before);
  });

  it.each(['40P01', '40001'])('%s 충돌은 같은 연결에서 한 번 재시도하고 확정 건수만 반환한다', async (code) => {
    const conflict = new QueryFailedError('검증용 SQL', [], Object.assign(new Error('검증 충돌'), { code }));
    const update = reviewWriter.saveReviewChanges.bind(reviewWriter);
    jest.spyOn(reviewWriter, 'saveReviewChanges').mockRejectedValueOnce(conflict).mockImplementation(update);
    const attempts = jest.fn(async () => {});
    expect(await service.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [incoming('retry')],
      collectedAt: firstAt,
      onSaveAttempt: attempts,
    }))
      .toMatchObject({ counts: { NEW: 1 }, reviewCreatedCount: 1 });
    expect(attempts).toHaveBeenNthCalledWith(1, 1, undefined);
    expect(attempts).toHaveBeenNthCalledWith(2, 2, conflict);
    expect((await state()).sources).toHaveLength(1);
    expect((await state()).reviews).toHaveLength(1);
  });

  it('재시도 대상 밖의 DB 오류는 한 번만 실행하고 모든 변경을 취소한다', async () => {
    const attempts = jest.fn(async () => {});
    await expect(service.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [{ ...incoming('invalid'), viewCount: -1 }],
      collectedAt: firstAt,
      onSaveAttempt: attempts,
    }))
      .rejects.toMatchObject({ driverError: { code: '23514' } });
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual({ sources: [], reviews: [], policies: [] });
  });

  it('이미 진행 중인 트랜잭션과 반환된 연결에서는 새 저장을 시작하지 않는다', async () => {
    await runner.startTransaction();
    await expect(save([])).rejects.toThrow('새 트랜잭션 연결');
    expect(runner.isTransactionActive).toBe(true);
    await runner.rollbackTransaction();
    await runner.release();
    await expect(save([])).rejects.toThrow('새 트랜잭션 연결');
  });
});
