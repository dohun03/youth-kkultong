import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DataSource, QueryRunner } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import type { Gov24Row } from '../../../src/modules/ingestion/sources/gov24/gov24-page';
import { transformGov24CollectionPolicy } from '../../../src/modules/ingestion/sources/gov24/gov24-policy.transform';
import { transformYouthCenterCollectionPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import type { YouthCenterRawPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-response.schema';
import { createCollectionWriter } from '../../helpers/policy-collection';

const official = 'https://www.gov.kr/portal/rcvfvrSvc/dtlEx/G01';
const youth = (id: string, title: string, extra = {}) =>
  transformYouthCenterCollectionPolicy({ plcyNo: id, plcyNm: title, ...extra }, new Map());
const gov = (id: string, title: string, extra = {}) => transformGov24CollectionPolicy({
  serviceList: { 서비스ID: id, 서비스명: title, ...extra }, serviceDetail: { 서비스ID: id }, supportConditions: { 서비스ID: id },
});

describe('수집 저장 트랜잭션의 중복 관계', () => {
  const schema = 'step4_' + randomUUID().replaceAll('-', '');
  const env = loadEnvironment();
  const writer = createCollectionWriter(env);
  let host: DataSource, db: DataSource, runner: QueryRunner;

  beforeAll(async () => {
    host = await createDataSource(env).initialize();
    await host.query(`CREATE SCHEMA "${schema}"`);
    db = await createDataSource(env).setOptions({ schema, extra: { options: `-c search_path=${schema}` } }).initialize();
    await db.runMigrations();
  });
  beforeEach(async () => {
    runner = db.createQueryRunner();
    await runner.connect();
  });
  afterEach(async () => {
    await runner.release();
    // 이 테스트가 만든 일회성 스키마 안의 행만 정리
    await db.query('TRUNCATE policy_duplicate_relations,policy_duplicate_groups,policy_reviews,source_policies,policies CASCADE');
  });
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (host?.isInitialized) {
      try { await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await host.destroy(); }
    }
  });

  const saveY = (...rows: ReturnType<typeof youth>[]) => writer.runCollectionTransaction(runner, {
    source: 'youthcenter',
    policies: rows,
    collectedAt: new Date(),
  });
  const saveG = (...rows: ReturnType<typeof gov>[]) => writer.runCollectionTransaction(runner, {
    source: 'gov24',
    policies: rows,
    collectedAt: new Date(),
  });
  type RelationRow = {
    a: string; b: string; left_source_policy_id: string; right_source_policy_id: string;
    evidence: { codes: string[]; titleScore: number; comparison: Record<string, string> };
  };
  const pairs = () => db.query<RelationRow[]>(`SELECT r.*,l.external_id AS a,s.external_id AS b FROM policy_duplicate_relations r
    JOIN source_policies l ON l.id=r.left_source_policy_id JOIN source_policies s ON s.id=r.right_source_policy_id ORDER BY r.id`);

  it('실제 비교 표본의 구형 ID, 공용 포털, 지역·회차가 다른 동명 사업을 구별한다', async () => {
    type Sample = { case: string; left: { raw: YouthCenterRawPolicy; id: string };
      right: { raw: Gov24Row; detail: Gov24Row; conditions: Gov24Row; id: string } };
    const samples: Sample[] = JSON.parse(readFileSync(resolve(__dirname, '../../../../../docs/api-research/mvp4/comparison/reviewed-cases.json'), 'utf8'));
    const selected = samples.filter((s) => ['S2', 'S3', 'D1', 'D2', 'U1'].includes(s.case));
    expect(selected).toHaveLength(5);
    await saveY(...selected.map((s) => transformYouthCenterCollectionPolicy(s.left.raw, new Map())));
    await saveG(...selected.map(({ right }) => transformGov24CollectionPolicy({
      serviceList: right.raw, serviceDetail: right.detail, supportConditions: right.conditions,
    })));
    const relations = await pairs();
    for (const s of selected) {
      const row = relations.find((r) => [r.a, r.b].includes(s.left.id) && [r.a, r.b].includes(s.right.id));
      if (s.case === 'D2') { expect(row).toBeUndefined(); continue; }
      if (!row) throw new Error(s.case + '의 중복 관계 누락');
      expect(row).toMatchObject({ decision: 'UNDECIDED', revision: 1, needs_review: true });
      expect(row.evidence.codes).toEqual(s.case === 'S2' ? ['CROSS_SOURCE_ID','EXACT_TITLE','TITLE_SIMILAR']
        : ['EXACT_TITLE','TITLE_SIMILAR']);
      if (s.case === 'D1') expect(row.evidence.comparison.agency).toBe('DIFFERENT');
      if (s.case === 'U1') expect(row.evidence.comparison.period).toBe('DIFFERENT');
    }
  });

  it('같은 상세 URL을 공유한 두 원본은 정부24 수집 전에 후보가 되고 수집 후에도 관계를 유지한다', async () => {
    const a = youth('A','가', { refUrlAddr1: official });
    const b = youth('B','나', { aplyUrlAddr: official });
    await saveY(a,b);
    const initial = await pairs();
    expect(initial).toHaveLength(1);
    expect(initial[0].evidence.codes).toEqual(['POLICY_URL']);
    // A가 수집에서 빠져도 대기 중인 검수 후보가 있으므로 비교 대상에 남음
    await saveY(b);
    expect(await pairs()).toEqual(initial);
    const g = gov('G01','다', { 상세조회URL: official });
    await saveG(g);
    const first = await pairs();
    expect(first).toHaveLength(3);
    expect(first).toContainEqual(initial[0]);
    for (const row of first) {
      expect(row.left_source_policy_id < row.right_source_policy_id).toBe(true);
      expect(row.evidence.codes).toEqual([row.a,row.b].includes('G01') ? ['CROSS_SOURCE_ID','POLICY_URL'] : ['POLICY_URL']);
    }
    expect(await db.query("SELECT missing_count FROM source_policies WHERE external_id='A'")).toEqual([{ missing_count: 1 }]);
    expect(await db.query('SELECT count(*)::int AS n FROM policies')).toEqual([{ n: 0 }]);
    await saveG(g);
    await saveY(a,b);
    expect(await pairs()).toEqual(first);
  });

  it('정부24 원본에 상세 URL이 없어도 두 출처의 수집 순서와 무관하게 서비스 ID로 연결한다', async () => {
    const a = youth('A', '가', { refUrlAddr1: official });
    const b = youth('B', '나', { refUrlAddr1: official.replace('G01', 'G02') });
    const g1 = gov('G01', '다');
    const g2 = gov('G02', '라');
    await saveG(g1);
    await saveY(a, b);
    const first = await pairs();
    expect(first).toHaveLength(1);
    expect([first[0].a, first[0].b].sort()).toEqual(['A', 'G01']);

    await saveG(g1, g2);
    const result = await pairs();
    expect(result).toHaveLength(2);
    expect(result).toContainEqual(first[0]);
    expect(result.map(({ a, b }) => [a, b].sort())).toContainEqual(['B', 'G02']);
    for (const row of result) expect(row.evidence.codes).toEqual(['CROSS_SOURCE_ID']);
  });

  it('제목과 링크 쌍을 합치고 링크로만 찾은 쌍에도 실제 제목 점수를 기록한다', async () => {
    await saveY(
      youth('A', '청년취업지원', { refUrlAddr1: official }),
      youth('B', '청년창업대출', { aplyUrlAddr: official }),
    );
    await saveG(gov('G01', '청년취업지원', { 상세조회URL: official }), gov('G02', '청년취업지원'));
    const result = await pairs();
    const findPair = (a: string, b: string) => result.find((row) => [row.a, row.b].includes(a) && [row.a, row.b].includes(b));
    const ab = findPair('A', 'B')!;
    expect(ab.evidence.codes).toEqual(['POLICY_URL']);
    const [{ score }] = await db.query(`
      SELECT public.similarity(a.normalized_title,b.normalized_title) AS score
      FROM source_policies a CROSS JOIN source_policies b WHERE a.external_id='A' AND b.external_id='B'
    `);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThan(0.50);
    expect(ab.evidence.titleScore).toBe(score);
    expect(findPair('A', 'G01')).toMatchObject({
      decision: 'UNDECIDED', revision: 1, evidence: { codes: ['CROSS_SOURCE_ID', 'POLICY_URL', 'EXACT_TITLE', 'TITLE_SIMILAR'], titleScore: 1 },
    });
    expect(findPair('A', 'G02')?.evidence.codes).toEqual(['EXACT_TITLE', 'TITLE_SIMILAR']);
    expect(result).toHaveLength(4);
  });

  it('A의 링크만 바뀌면 A가 포함된 관계만 갱신하고 B와 C의 관계는 유지한다', async () => {
    const a = youth('A', '가', { refUrlAddr1: official, refUrlAddr2: official });
    const b = youth('B', '나', { aplyUrlAddr: official });
    const c = gov('G02', '다', { 상세조회URL: official });
    await saveY(a, b);
    const [ab] = await pairs();
    await saveG(c);
    const first = await pairs();
    expect(first).toHaveLength(3);
    expect(first).toContainEqual(ab);
    const bc = first.find((row) => ![row.a, row.b].includes('A'));
    expect(bc?.evidence.codes).toEqual(['POLICY_URL']);

    await saveY(youth('A', '가'), b);
    const result = await pairs();
    expect(result).toHaveLength(3);
    expect(result).toContainEqual(bc);
    for (const row of result.filter((r) => [r.a, r.b].includes('A'))) {
      expect(row).toMatchObject({
        is_candidate: false, needs_review: false, revision: 2, decision: 'UNDECIDED', evidence: { codes: [] },
        history: [{
          action: 'EVIDENCE_CHANGED',
          before: { isCandidate: true, needsReview: true, evidence: { codes: ['POLICY_URL'] } },
          after: { isCandidate: false, needsReview: false },
          evidence: { codes: [] },
        }],
      });
    }
    await saveY(a, b);
    const restored = await pairs();
    expect(restored).toContainEqual(bc);
    expect(restored.map((r) => r.evidence.codes)).toEqual(first.map((r) => r.evidence.codes));
    for (const row of restored.filter((r) => [r.a, r.b].includes('A'))) {
      expect(row).toMatchObject({
        revision: 3, history: [
          { before: { isCandidate: true }, after: { isCandidate: false } },
          { before: { isCandidate: false }, after: { isCandidate: true } },
        ],
      });
    }
    // 마지막 판단 이력의 시각과 행의 변경 시각은 같은 트랜잭션 시각
    expect(await db.query(`
      SELECT bool_and((history->-1->>'at')::timestamptz=updated_at) AS valid
      FROM policy_duplicate_relations WHERE revision=3
    `)).toEqual([{ valid: true }]);
  });

  it('시각·조회수는 판단을 유지하고, 자격 변경은 재검수 이력과 기존 그룹을 함께 보존한다', async () => {
    const a = youth('A','청년 정책');
    const b = gov('G01','청년정책');
    await saveY(a); await saveG(b);
    const [row] = await pairs();
    const groupId = randomUUID();
    await db.transaction(async (m) => {
      await m.query("INSERT INTO policy_duplicate_groups(id,status,representative_source_policy_id) VALUES ($1,'ACTIVE',$2)",[groupId,row.left_source_policy_id]);
      await m.query('UPDATE source_policies SET duplicate_group_id=$1',[groupId]);
      await m.query("UPDATE policy_duplicate_relations SET decision='SAME',needs_review=false");
    });
    const before = await pairs();
    await saveY(youth('A','청년 정책',{ inqCnt: '42', lastMdfcnDt: '2026-12-09 10:00:00' }));
    expect(await pairs()).toEqual(before);
    const changed = youth('A','청년 정책',{ addAplyQlfcCndCn: '추가 거주 조건' });
    await expect(writer.runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [changed],
      collectedAt: new Date(),
      saveRunResult: async () => { throw new Error('검증용 커밋 중단'); },
    })).rejects.toThrow('검증용 커밋 중단');
    expect(await pairs()).toEqual(before);
    await saveY(changed);
    expect((await pairs())[0]).toMatchObject({ decision:'SAME',revision:2,needs_review:true,
      history:[{ action:'EVIDENCE_CHANGED',before:{decision:'SAME',needsReview:false},after:{decision:'SAME',needsReview:true} }] });
    expect(await db.query('SELECT distinct duplicate_group_id AS id FROM source_policies')).toEqual([{ id:groupId }]);
  });

  it('대기와 공개본이 모두 없는 누락 원본은 제외하고 재등장하면 같은 관계를 활성화한다', async () => {
    const a = youth('A','증거 보존');
    await saveY(a);
    await saveG(gov('G01','증거 보존'));
    const [before] = await pairs();
    // 원본에 연결된 대기가 없는 상황을 격리 스키마에서 구성
    await db.query("DELETE FROM policy_reviews WHERE source_policy_id IN (SELECT id FROM source_policies WHERE source='youthcenter')");
    await saveY(youth('B','별건'));
    expect((await pairs())[0]).toMatchObject({ a: before.a, b: before.b, revision: 2, is_candidate: false, needs_review: false });
    await saveY(a);
    expect((await pairs())[0]).toMatchObject({ a: before.a, b: before.b, revision: 3, is_candidate: true, needs_review: true });
  });

  it.each(['DISTINCT','UNLINKED'])('%s의 동일 근거는 유지하고 새로운 근거가 생기면 대기로 돌린다', async (decision) => {
    const a = youth('A','주택 지원');
    const g = gov('G01','주택지원');
    await saveY(a); await saveG(g);
    await db.query('UPDATE policy_duplicate_relations SET decision=$1,needs_review=false', [decision]);
    const before = await pairs();
    await saveY(a);
    expect(await pairs()).toEqual(before);
    await saveY(youth('A','주택 지원',{ refUrlAddr2: official }));
    expect((await pairs())[0]).toMatchObject({ decision:'UNDECIDED',revision:2,needs_review:true,
      history:[{before:{decision},after:{decision:'UNDECIDED'}}] });
  });
});
