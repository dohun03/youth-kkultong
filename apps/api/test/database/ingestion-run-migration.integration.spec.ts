import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { loadEnvironment } from '../../src/common/environment';
import { createDataSource } from '../../src/database/data-source';
import { CreateIngestionRuns1795114800000 } from '../../src/database/migrations/1795114800000-create-ingestion-runs';
import { CreatePolicies1792162800000 } from '../../src/database/migrations/1792162800000-create-policies';
import { CreateRegions1792162801000 } from '../../src/database/migrations/1792162801000-create-regions';
import { CreatePolicyReviewTables1793199600000 } from '../../src/database/migrations/1793199600000-create-policy-review-tables';
import { IngestionRun } from '../../src/modules/ingestion/entities/ingestion-run.entity';

describe('격리 DB의 수집 실행 Migration', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step18_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(environment.DATABASE_URL);
  url.pathname = `/${name}`;
  let host: DataSource;
  let database: DataSource;
  let created = false;

  beforeAll(async () => {
    host = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    database = createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({
      entities: [IngestionRun], migrations: [CreatePolicies1792162800000, CreateRegions1792162801000, CreatePolicyReviewTables1793199600000],
    });
    await database.initialize();
    await database.runMigrations();
    // 기존 세 테이블군에 자료를 넣고 변경 전후의 행 전체를 비교
    await database.query(`INSERT INTO "regions" (code, name, province_name, is_active) VALUES ('00001', '검증 지역', '검증 시도', true)`);
    await database.query(`INSERT INTO "source_policies" (source, external_id, title, raw_json, content_hash)
      VALUES ('youthcenter', 'step18', '검증 정책', '{"plcyNo":"step18"}', repeat('a', 64))`);
    await database.query(`INSERT INTO "policy_reviews" (source_policy_id, kind, content_hash, raw_snapshot)
      SELECT id, 'NEW', repeat('a', 64), '{"plcyNo":"step18"}' FROM "source_policies"`);
    const before = await database.query(`SELECT
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY id)) FROM "source_policies" t) AS source_hash,
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY id)) FROM "policy_reviews" t) AS review_hash,
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY code)) FROM "regions" t) AS region_hash`);
    database.migrations.push(new CreateIngestionRuns1795114800000());
    await database.runMigrations();
    const after = await database.query(`SELECT
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY id)) FROM "source_policies" t) AS source_hash,
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY id)) FROM "policy_reviews" t) AS review_hash,
      (SELECT md5(string_agg(row_to_json(t)::text, '' ORDER BY code)) FROM "regions" t) AS region_hash`);
    expect(after).toEqual(before);
  });

  afterAll(async () => {
    try { if (database?.isInitialized) await database.destroy(); }
    finally {
      try { if (created && host?.isInitialized) await host.query(`DROP DATABASE "${name}"`); }
      finally { if (host?.isInitialized) await host.destroy(); }
    }
  });

  const base = () => ({
    source: 'youthcenter', trigger: 'WEB', request_id: randomUUID(), requested_by: 'admin',
    owner_pid: 1, owner_backend_start: new Date('2026-11-19T00:00:00Z'),
    accepted_at: new Date('2026-11-19T01:00:00Z'), updated_at: new Date('2026-11-19T01:00:00Z'),
  });
  const result = {
    counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
    reviewCreatedCount: 1, reviewSupersededCount: 0, publicViewUpdatedCount: 0,
  };

  /** 제약 위반이 난 문장도 다음 사례와 분리해 확인 */
  async function insert(values: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(values);
    await database.query(`INSERT INTO "ingestion_runs" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')})`,
      keys.map((key) => values[key]));
  }

  it('현행 엔티티의 출처별 인덱스와 이전 DB의 이력 정렬을 확인한다', async () => {
    const metadata = database.getMetadata(IngestionRun);
    const indexColumns = Object.fromEntries(metadata.indices.map((index) => [
      index.name,
      index.columns.map((column) => column.databaseName),
    ]));
    expect(indexColumns).toMatchObject({
      UQ_ingestion_runs_active_source: ['source'],
      UQ_ingestion_runs_source_request_id: ['source', 'request_id'],
      IDX_ingestion_runs_source_accepted: ['source', 'accepted_at', 'id'],
      IDX_ingestion_runs_last_success: ['source', 'finished_at', 'id'],
    });
    const indexes: { indexname: string; indexdef: string }[] = await database.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='ingestion_runs'`,
    );
    const byName = Object.fromEntries(indexes.map((index) => [index.indexname, index.indexdef]));
    expect(byName.UQ_ingestion_runs_active_source).toContain("WHERE ((status)::text = ANY");
    expect(byName.IDX_ingestion_runs_source_accepted).toContain('accepted_at DESC, id');
    expect(byName.IDX_ingestion_runs_last_success).toContain('finished_at DESC, id');
  });

  it('정상 접수, 확정 결과와 중단 결과를 저장하고 같은 요청과 활성 출처를 보호한다', async () => {
    const active = base();
    await insert(active);
    await expect(insert({ ...base(), request_id: active.request_id })).rejects.toMatchObject({ code: '23505' });
    await expect(insert(base())).rejects.toMatchObject({ code: '23505' });
    await database.query(`UPDATE "ingestion_runs" SET status='SUCCESS', started_at='2026-11-19T01:00:00Z',
      finished_at='2026-11-19T01:01:00Z', collected_at='2026-11-19T01:01:00Z', updated_at='2026-11-19T01:01:00Z',
      commit_outcome='COMMITTED', result=$1 WHERE request_id=$2`, [JSON.stringify(result), active.request_id]);
    await insert({ ...base(), trigger: 'CLI', request_id: null, requested_by: null,
      status: 'INTERRUPTED', stage: 'RUN_STATE', failures: JSON.stringify([{ stage: 'RUN_STATE', reason: 'UNEXPECTED_ERROR' }]) });
    expect((await database.query(`SELECT count(*)::int AS count FROM "ingestion_runs"`))[0].count).toBe(2);
  });

  it('누락된 JSON 키, 정수 범위, 시각과 안전하지 않은 실패 정보를 거부한다', async () => {
    const complete = { ...base(), status: 'FAILED', started_at: '2026-11-19T01:00:00Z',
      finished_at: '2026-11-19T01:01:00Z', updated_at: '2026-11-19T01:01:00Z',
      failures: JSON.stringify([{ stage: 'DATABASE', reason: 'QUERY_FAILED', code: '40P01' }]) };
    for (const values of [
      { ...complete, commit_outcome: 'COMMITTED', collected_at: '2026-11-19T01:01:00Z', result: JSON.stringify({ ...result, counts: { NEW: 1 } }) },
      { ...complete, commit_outcome: 'COMMITTED', collected_at: '2026-11-19T01:01:00Z', result: JSON.stringify({ ...result, counts: { ...result.counts, NEW: 2147483648 } }) },
      { ...complete, started_at: '2026-11-19T00:59:00Z' },
      { ...complete, failures: JSON.stringify([{ stage: 'DATABASE', reason: 'QUERY_FAILED', policyId: 'secret' }]) },
      { ...complete, failures: JSON.stringify([{ stage: 'DATABASE', reason: 'raw SQL' }]) },
    ]) await expect(insert(values)).rejects.toMatchObject({ code: '23514' });
  });
});
