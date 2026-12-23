import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDataSource } from '../../src/database/data-source';
import { loadEnvironment } from '../../src/common/environment';
import { CreatePolicies1792162800000 } from '../../src/database/migrations/1792162800000-create-policies';
import { CreateRegions1792162801000 } from '../../src/database/migrations/1792162801000-create-regions';
import { CreatePolicyReviewTables1793199600000 } from '../../src/database/migrations/1793199600000-create-policy-review-tables';
import { CreateIngestionRuns1795114800000 } from '../../src/database/migrations/1795114800000-create-ingestion-runs';
import { AddCommonPolicyStorage1796770800000 } from '../../src/database/migrations/1796770800000-add-common-policy-storage';
import { createYouthCenterPolicyContentHash as hash } from '../../src/modules/ingestion/sources/youth-center/youth-center-policy.hash';

describe('공통 저장 이관의 스냅샷 경계와 전체 롤백', () => {
  const schema = `mvp4_step1_${randomUUID().replaceAll('-', '')}`;
  let host: DataSource;
  let db: DataSource;
  const approved = { plcyNo: 'versions', plcyNm: '승인 제목', lclsfNm: '일자리', inqCnt: '1',
    addAplyQlfcCndCn: ' 승인 대상 ', sprtTrgtMinAge: '19', sprtTrgtMaxAge: '34', jobCd: '0013003', schoolCd: '0049010', zipCd: '11110' };
  const latest = { ...approved, plcyNm: '최신 제목 (서울 2026 2차)', lclsfNm: '주거', inqCnt: '99', addAplyQlfcCndCn: '미승인 최신 대상' };
  const candidate = { ...approved, lclsfNm: '교육', inqCnt: '55', addAplyQlfcCndCn: '검수 당시 대상' };
  let before: unknown;

  beforeAll(async () => {
    const env = loadEnvironment();
    host = createDataSource(env).setOptions({ entities: [], migrations: [] }); await host.initialize();
    await host.query(`CREATE SCHEMA "${schema}"`);
    db = createDataSource(env).setOptions({ schema, entities: [],
      migrations: [CreatePolicies1792162800000, CreateRegions1792162801000, CreatePolicyReviewTables1793199600000, CreateIngestionRuns1795114800000],
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema},public` } });
    await db.initialize(); await db.runMigrations();
    await db.query("INSERT INTO regions (code,name,province_name,is_active) VALUES ('11110','종로구','서울특별시',true)");
    await db.query(`INSERT INTO policies (source,external_id,title,raw_json,content_hash) VALUES ('youthcenter','versions','승인 제목',$1,$2)`, [approved, hash(approved)]);
    await db.query(`INSERT INTO source_policies (source,external_id,title,raw_json,content_hash) VALUES ('youthcenter','versions',$1,$2,$3)`, [latest.plcyNm, latest, hash(latest)]);
    await db.query(`INSERT INTO policy_reviews (source_policy_id,kind,content_hash,raw_snapshot,base_policy_id,base_content_hash,base_raw_snapshot)
      SELECT s.id,'CHANGED',$1,$2,p.id,p.content_hash,p.raw_json FROM source_policies s JOIN policies p USING(source,external_id)`, [hash(candidate), candidate]);
    const incomplete = { plcyNo: 'fallback', plcyNm: '승인 컬럼 대체', inqCnt: '7' };
    await db.query(`INSERT INTO policies (source,external_id,title,category,extra_qualification,age_min,age_max,job_codes,school_codes,region_codes,raw_json,content_hash)
      VALUES ('youthcenter','fallback','승인 컬럼 대체','복지문화','승인 컬럼의 대상',20,39,ARRAY['0013010'],ARRAY['0049007'],ARRAY['11110'],$1,$2)`, [incomplete, hash(incomplete)]);
    before = await originals();
    db.migrations.push(new AddCommonPolicyStorage1796770800000());
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (host?.isInitialized) { await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await host.destroy(); }
  });

  /** 새 파생 컬럼을 제외한 원본, 해시와 검수 이력의 전후 비교 */
  async function originals(): Promise<unknown> {
    const rows = [];
    for (const [table, added] of [
      ['policies', ['categories', 'target_text', 'condition_states']],
      ['source_policies', ['categories', 'normalized_title', 'duplicate_group_id', 'duplicate_hidden']],
      ['policy_reviews', ['categories']],
    ] as const) rows.push(await db.query(`SELECT to_jsonb(t) - $1::text[] AS row FROM ${table} t ORDER BY id`, [added]));
    return rows;
  }

  it('값 채우기 중 오류가 나면 스키마, 예약과 실행 검증 함수까지 모두 롤백', async () => {
    const originalFunction = await db.query(`SELECT pg_get_functiondef('${schema}.ingestion_run_result_valid(jsonb)'::regprocedure) AS definition`);
    await db.query(`CREATE FUNCTION fail_backfill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '이관 중단 검증'; END $$`);
    await db.query('CREATE TRIGGER fail_backfill BEFORE UPDATE ON policies FOR EACH ROW EXECUTE FUNCTION fail_backfill()');
    await expect(db.runMigrations()).rejects.toThrow('이관 중단 검증');
    expect(await originals()).toEqual(before);
    expect(await db.query(`SELECT to_regclass('${schema}.ingestion_schedule_settings') AS schedules,
      to_regclass('${schema}.policy_duplicate_groups') AS groups`)).toEqual([{ schedules: null, groups: null }]);
    expect(await db.query(`SELECT pg_get_functiondef('${schema}.ingestion_run_result_valid(jsonb)'::regprocedure) AS definition`)).toEqual(originalFunction);
    expect(await db.query("SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema=$1 AND column_name='categories'", [schema])).toEqual([{ count: 0 }]);
    await db.query('DROP TRIGGER fail_backfill ON policies'); await db.query('DROP FUNCTION fail_backfill()');
  });

  it('공개본, 최신 원본과 후보의 서로 다른 분류 및 지원 대상을 각각 보존', async () => {
    await db.runMigrations();
    expect(await db.query("SELECT categories,target_text,condition_states FROM policies WHERE external_id='versions'")).toEqual([{
      categories: ['EMPLOYMENT'], target_text: '승인 대상', condition_states: { age: 'KNOWN', job: 'KNOWN', school: 'UNRESTRICTED', region: 'KNOWN' },
    }]);
    expect(await db.query('SELECT categories,normalized_title FROM source_policies')).toEqual([{ categories: ['HOUSING'], normalized_title: '최신제목서울20262차' }]);
    expect(await db.query('SELECT categories FROM policy_reviews')).toEqual([{ categories: ['EDUCATION'] }]);
    expect(await originals()).toEqual(before);
  });

  it('승인 원문 키가 없을 때 승인 컬럼을 사용하고 최신 원본으로 대체하지 않음', async () => {
    expect(await db.query("SELECT categories,target_text,condition_states FROM policies WHERE external_id='fallback'")).toEqual([{
      categories: ['WELFARE'], target_text: '승인 컬럼의 대상', condition_states: { age: 'KNOWN', job: 'UNRESTRICTED', school: 'KNOWN', region: 'KNOWN' },
    }]);
    expect(await db.runMigrations()).toEqual([]);
  });
});
