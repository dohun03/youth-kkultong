import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { AdminReviewDetail, ReviewListItem, DuplicateDetail, DuplicateSummary, DuplicateGroupView } from '@youth-kkultong/shared';
import type { DataSource } from 'typeorm';
import request from 'supertest';
import { loadEnvironment } from '../../src/common/environment';
import * as protection from '../../src/common/request-protection';
import * as database from '../../src/database/data-source';
import { createApplication } from '../../src/main';
import { PolicyRepository } from '../../src/modules/policies/repositories/policy.repository';
import type { PolicyCollectionInput } from '../../src/modules/policies/types/policy-write.types';
import { transformYouthCenterCollectionPolicy } from '../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import type { YouthCenterRawPolicy } from '../../src/modules/ingestion/sources/youth-center/youth-center-response.schema';
import { transformGov24CollectionPolicy } from '../../src/modules/ingestion/sources/gov24/gov24-policy.transform';
import type { Gov24Row } from '../../src/modules/ingestion/sources/gov24/gov24-page';
import { testAdminValues } from '../helpers/admin';
import { createCollectionWriter } from '../helpers/policy-collection';

const base = '/api/v1/admin/duplicate-relations';
const groupPath = '/api/v1/admin/duplicate-groups';
const reason = '모집 단위와 지원 자격 확인';
const origin = testAdminValues.ADMIN_WEB_ORIGIN;
const youth = (id: string, extra = {}) => transformYouthCenterCollectionPolicy({
  plcyNo: id, plcyNm: '지원사업 ' + id, refUrlAddr1: 'https://www.gov.kr/portal/rcvfvrSvc/dtlEx/G01', ...extra,
}, new Map());

/** 실제 로그인, 수집 저장, 관리자 결정과 공개 조회를 같은 임시 스키마에서 검증 */
describe('관리자 중복 관계와 공개 대표', () => {
  const schema = 'test_duplicates_' + randomUUID().replaceAll('-', '');
  const env = loadEnvironment();
  const writer = createCollectionWriter(env);
  let requestTime = Date.now();
  let host: DataSource, db: DataSource, app: INestApplication, cookie: string;

  beforeAll(async () => {
    host = await database.createDataSource(env).initialize();
    await host.query(`CREATE SCHEMA "${schema}"`);
    db = database.createDataSource(env).setOptions({ schema, extra: { options: `-c search_path=${schema}` } });
    const factory = jest.spyOn(database, 'createDataSource').mockReturnValue(db);
    // 요청 제한 미들웨어에만 테스트 시계를 연결해 각 사례의 호출 횟수를 독립적으로 집계
    const limiter = protection.createRequestProtection(() => requestTime);
    const requestFactory = jest.spyOn(protection, 'createRequestProtection').mockReturnValue(limiter);
    try { app = await createApplication(testAdminValues); } finally {
      requestFactory.mockRestore();
      factory.mockRestore();
    }
    await db.runMigrations();
    await app.listen(0, '127.0.0.1');
    const login = await http().post('/api/v1/admin/auth/login').set('Origin', origin)
      .send({ username: testAdminValues.ADMIN_USERNAME, password: 'test-only-password' }).expect(200);
    cookie = login.headers['set-cookie'][0].split(';')[0];
  });

  beforeEach(() => { requestTime += 60_001; });

  afterEach(async () => {
    await db.query(`TRUNCATE "${schema}".source_policies, "${schema}".policies,
      "${schema}".policy_duplicate_groups CASCADE`);
  });

  afterAll(async () => {
    try { if (app) await app.close(); } finally {
      if (db?.isInitialized) await db.destroy();
      if (host?.isInitialized) {
        try { await host.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await host.destroy(); }
      }
    }
  });

  const http = () => request(app.getHttpServer());
  const get = (path: string) => http().get(path).set('Cookie', cookie);
  const decide = (path: string, body: object) => http().post(path + '/decision')
    .set('Origin', origin).set('Cookie', cookie).send({ reason, ...body });
  const group = async (id: string): Promise<DuplicateGroupView> => (await get(groupPath + '/' + id).expect(200)).body;
  const detail = async (id: string): Promise<DuplicateDetail> => (await get(base + '/' + id).expect(200)).body;
  const list = async (query = ''): Promise<DuplicateSummary[]> => (await get(base + query).expect(200)).body.items;
  const pair = (items: DuplicateSummary[], a: string, b: string) => items.find(({ left, right }) =>
    [left.externalId, right.externalId].includes(a) && [left.externalId, right.externalId].includes(b))!;
  const side = (row: DuplicateDetail, name: string) => row.left.externalId === name ? row.left : row.right;
  const rep = (row: DuplicateDetail, name: string) => ({
    representativeSourcePolicyId: side(row, name).sourcePolicyId,
    representativeContentHash: side(row, name).latestSource.contentHash,
  });

  /** 실제 수집 경로에서 신규 원본과 모든 쌍의 증거를 생성 */
  async function collect(source: 'youthcenter' | 'gov24', policies: PolicyCollectionInput[]) {
    const runner = db.createQueryRunner();
    try {
      await writer.runCollectionTransaction(runner, { source, policies, collectedAt: new Date() });
    } finally { await runner.release(); }
  }

  async function setup(ids: string, published = ids) {
    if (published) await new PolicyRepository().upsertPolicies(db.manager, [...published].map((id) => youth(id)));
    await collect('youthcenter', [...ids].map((id) => youth(id)));
    return list();
  }

  /** 사용자가 실제 상세에서 확인한 대표 원본과 그룹 버전을 제출 */
  function confirmBody(row: DuplicateDetail, name: string) {
    const groupRevisions = [row.left.group, row.right.group].flatMap((g) => g ? [{ id: g.id, revision: g.revision }] : []);
    return { action: 'CONFIRM_SAME', revision: row.revision, groupRevisions, ...rep(row, name) };
  }
  async function confirm(summary: DuplicateSummary, name: string): Promise<DuplicateDetail> {
    const row = await detail(summary.id);
    return (await decide(base + '/' + row.id, confirmBody(row, name)).expect(200)).body;
  }

  /** 공개 목록과 상세 UUID를 별도 HTTP 요청에서 다시 확인 */
  async function visible(keyword?: string) {
    const result = await http().post('/api/v1/policies/search').send({ includeClosed: true, keyword }).expect(200);
    return result.body.items.map((item: { title: string }) => item.title).sort();
  }
  async function published(id: string, representativePolicyId: string | null) {
    const result = await http().get('/api/v1/policies/' + id).expect(200);
    expect(result.body).toMatchObject({ id, representativePolicyId });
    expect(result.body).not.toHaveProperty('rawJson');
  }

  const reviews = '/api/v1/admin/reviews';
  const submit = (path: string, body: object) => http().post(reviews + '/' + path)
    .set('Origin', origin).set('Cookie', cookie).send(body);
  const hashes = ({ contentHash, baseContentHash }: ReviewListItem) => ({ contentHash, baseContentHash });
  const approve = (row: ReviewListItem) => submit(row.id + '/approve', { ...hashes(row), confirmYouthRelevance: true });
  const inspect = async (id: string): Promise<AdminReviewDetail> => (await get(reviews + '/' + id).expect(200)).body;

  it('미확인 중복은 승인만 제한하며 거절과 다른 후보의 일괄 승인은 허용한다', async () => {
    await collect('youthcenter', [youth('A'), youth('B'), youth('C', {
      plcyNm: '독립 주택 임차료', refUrlAddr1: null, lclsfNm: '주거', aplyUrlAddr: 'javascript:void(0)',
    })]);
    const blocked = (await get(reviews + '?duplicateState=UNRESOLVED').expect(200)).body;
    expect(blocked.pagination.total).toBe(2);
    const [a, b] = blocked.items;
    const c = (await get(reviews + '?category=HOUSING&quality=HAS_WARNING&duplicateState=NONE').expect(200)).body.items[0];
    expect((await inspect(c.id)).qualityWarnings.map((item) => item.code)).toContain('INVALID_LINK');
    expect(await inspect(a.id)).toMatchObject({ canReview: true, canApprove: false, approvalBlockedReason: 'UNRESOLVED_DUPLICATES' });
    await submit(a.id + '/approve', hashes(a)).expect(400);
    expect((await approve(a).expect(409)).body.code).toBe('UNRESOLVED_DUPLICATES');
    const items = [a, c].map((row) => ({ id: row.id, ...hashes(row) }));
    await submit('batch-approve', { items, confirmYouthRelevance: false }).expect(400);
    const result = await submit('batch-approve', { items, confirmYouthRelevance: true }).expect(200);
    expect(result.body.items).toMatchObject([{ outcome: 'CONFLICT', code: 'UNRESOLVED_DUPLICATES' }, { outcome: 'SUCCESS' }]);
    await submit(b.id + '/reject', { ...hashes(b), reason }).expect(200);
    expect((await submit('batch-status', { ids: [a.id, b.id, c.id] }).expect(200)).body.items)
      .toMatchObject([{ status: 'PENDING' }, { status: 'REJECTED' }, { status: 'APPROVED' }]);
  });

  it('A가 공개된 동안 B를 대표로 지정하고 지정 버전의 승인과 동시에 목록을 전환한다', async () => {
    const ab = await confirm((await setup('AB', 'A'))[0], 'A');
    const a = side(ab, 'A');
    const b = side(ab, 'B');
    const row = (await inspect(b.pendingReviewId!)).review;
    expect(await visible()).toEqual(['지원사업 A']);
    const decision = { action: 'SET_REPRESENTATIVE', revision: a.group!.revision, ...rep(ab, 'B') };
    const url = groupPath + '/' + a.groupId;
    const pending = (await decide(url, decision).expect(200)).body;
    expect(await visible()).toEqual(['지원사업 A']);
    await decide(url, decision).expect(409);
    const approved = (await approve(row).expect(200)).body;
    expect(await visible()).toEqual(['지원사업 B']);
    expect(await group(a.groupId!)).toMatchObject({ revision: pending.revision + 1, pendingRepresentativeContentHash: null });
    await published(a.policyId!, approved.policyId);
    await published(approved.policyId, null);
  });

  it.each(['거절', '대체'])('대기 대표 B의 지정 버전을 %s하면 A의 노출을 유지한다', async (mode) => {
    const ab = await confirm((await setup('AB', 'A'))[0], 'B');
    const row = (await inspect(side(ab, 'B').pendingReviewId!)).review;
    if (mode === '거절') await submit(row.id + '/reject', { ...hashes(row), reason }).expect(200);
    else {
      await collect('youthcenter', [youth('A'), youth('B', { plcyKywdNm: '새 키워드' })]);
      await approve(row).expect(409);
      const latest = await inspect((await inspect(row.id)).latestPendingReviewId!);
      await approve(latest.review).expect(200);
    }
    expect(await visible()).toEqual(['지원사업 A']);
  });

  it('세 후보를 한 줄로 묶고 필터에서 빠진 대표와 내부 미판정 쌍을 구분한다', async () => {
    const pairs = await setup('ABC', '');
    await confirm(pair(pairs, 'A', 'B'), 'A');
    const ac = await confirm(pair(pairs, 'A', 'C'), 'A');
    const a = side(ac, 'A');
    expect(await visible()).toEqual([]);
    const page = (await get(reviews + '?duplicateState=RESOLVED').expect(200)).body;
    expect(page.pagination.total).toBe(1);
    expect(page.items[0].duplicateGroup).toEqual({ id: a.groupId, pendingCount: 3,
      representativeTitle: '지원사업 A', representativeReviewId: a.pendingReviewId });
    const filtered = (await get(reviews + '?keyword=B').expect(200)).body.items[0];
    expect(filtered.duplicateGroup).toMatchObject({ pendingCount: 1, representativeReviewId: null });
    const expanded = (await get(reviews + '?duplicateGroupId=' + a.groupId).expect(200)).body;
    expect(expanded.items).toHaveLength(3);
    const b = await inspect(filtered.id);
    expect(b.canApprove).toBe(true);
    expect(b.duplicateRelations.map(({ state }) => state)).toContain('SAME_GROUP');
    await approve(b.review).expect(200);
    expect(await visible()).toEqual([]);
    await approve((await inspect(a.pendingReviewId!)).review).expect(200);
    expect(await visible()).toEqual(['지원사업 A']);
    await approve((await inspect(side(ac, 'C').pendingReviewId!)).review).expect(200);
    expect(await visible()).toEqual(['지원사업 A']);
  });

  it('정부24의 경고, 분야, 공개 UUID, 변경 차이와 거절 후 누락을 확인한다', async () => {
    const common = { 서비스ID: 'G07', 서비스명: '월세 지원' };
    const raw = {
      serviceList: { ...common, 서비스분야: '주거·자립', 조회수: 1, 등록일시: '잘못된 시각' },
      serviceDetail: { ...common, 지원대상: '청년', 온라인신청사이트URL: '잘못된 주소' },
      supportConditions: { ...common, JA0110: 39, JA0111: 19 },
    };
    await collect('gov24', [transformGov24CollectionPolicy(raw)]);
    const query = '?source=gov24&category=HOUSING&keyword=월세';
    const row = (await get(reviews + query + '&quality=HAS_WARNING').expect(200)).body.items[0];
    const first = await inspect(row.id);
    expect(first.review).toEqual(row);
    expect(first.qualityWarnings).toHaveLength(row.qualityWarningCount);
    expect(first.qualityWarnings.map(({ code }) => code)).toEqual(expect.arrayContaining(['INVALID_LINK', 'INVALID_VALUE']));
    expect(first.canApprove).toBe(true);
    const id = (await approve(row).expect(200)).body.policyId;
    const publicRows = await db.query('SELECT id, categories, target_text, condition_states FROM policies');
    expect(publicRows).toEqual([{ id, categories: ['HOUSING'], target_text: '청년',
      condition_states: { age: 'UNKNOWN', region: 'UNKNOWN', job: 'UNKNOWN', school: 'UNKNOWN' } }]);
    const next = { ...raw, serviceList: { ...raw.serviceList, 조회수: -1 },
      serviceDetail: { ...raw.serviceDetail, 선정기준: null } };
    await collect('gov24', [transformGov24CollectionPolicy(next)]);
    const changed = (await get(reviews + query).expect(200)).body.items[0];
    const current = await inspect(changed.id);
    expect(current.review).toEqual(changed);
    expect(current.review.importance).toBe('HIGH');
    const previous = await inspect(row.id);
    expect(previous.qualityWarnings).toEqual(first.qualityWarnings);
    expect(previous.latestSourceWarnings).toEqual(current.qualityWarnings);
    expect(previous.latestSourceWarnings).not.toEqual(previous.qualityWarnings);
    expect(current.changedFields).toEqual([{ key: 'serviceDetail.선정기준', beforeExists: false, afterExists: true, before: null, after: null }]);
    await submit(changed.id + '/reject', { ...hashes(changed), reason }).expect(200);
    expect((await inspect(row.id)).currentPublished).toEqual({ id, raw, contentHash: row.contentHash });
    expect((await get(reviews + query + '&status=PROCESSED').expect(200)).body.pagination.total).toBe(2);
    await collect('gov24', [transformGov24CollectionPolicy({
      serviceList: { 서비스명: '대체', 서비스ID: 'G08' }, serviceDetail: { 서비스ID: 'G08' }, supportConditions: { 서비스ID: 'G08' },
    })]);
    expect((await get('/api/v1/admin/source-policies/missing?source=gov24').expect(200)).body.items)
      .toMatchObject([{ externalId: 'G07', policyId: id }]);
    expect((await get('/api/v1/admin/source-policies/missing?source=youthcenter').expect(200)).body.items).toEqual([]);
  });

  it('대표 승인 직후 이력 저장이 실패하면 공개본, 그룹 버전과 두 원본의 노출을 함께 되돌린다', async () => {
    const ab = await confirm((await setup('AB', 'A'))[0], 'B');
    const b = side(ab, 'B');
    const row = (await inspect(b.pendingReviewId!)).review;
    const before = await group(b.groupId!);
    await db.query("ALTER TABLE policy_reviews ADD CONSTRAINT block_approval CHECK (status <> 'APPROVED')");
    try {
      await approve(row).expect(500);
      expect(await group(b.groupId!)).toEqual(before);
      expect(await visible()).toEqual(['지원사업 A']);
      expect(await inspect(row.id)).toMatchObject({ currentPublished: null, canApprove: true });
    } finally {
      await db.query('ALTER TABLE policy_reviews DROP CONSTRAINT block_approval');
    }
  });

  it('대표 변경과 하위 승인 요청의 순서에 관계없이 승인된 새 대표만 노출한다', async () => {
    const ab = await confirm((await setup('AB', 'A'))[0], 'A');
    const b = side(ab, 'B');
    const row = (await inspect(b.pendingReviewId!)).review;
    const [approval] = await Promise.all([
      approve(row).expect(200),
      decide(groupPath + '/' + b.groupId, { action: 'SET_REPRESENTATIVE', revision: b.group!.revision, ...rep(ab, 'B') }).expect(200),
    ]);
    expect(await visible()).toEqual(['지원사업 B']);
    expect(await group(b.groupId!)).toMatchObject({ pendingRepresentativeContentHash: null, representativePolicyId: approval.body.policyId });
    await published(side(ab, 'A').policyId!, approval.body.policyId);
  });

  it('A의 기존 공개 UUID를 유지하며 새 대표 A의 승인으로 B와 C의 목록만 숨긴다', async () => {
    const pairs = await setup('ABC');
    await collect('youthcenter', [youth('A', { plcyExplnCn: '새 소개' }), youth('B'), youth('C')]);
    const ab = await confirm(pair(pairs, 'A', 'B'), 'A');
    const ac = await confirm(pair(pairs, 'A', 'C'), 'A');
    const a = side(ac, 'A');
    const pending = await inspect(a.pendingReviewId!);
    expect(pending.currentPublished!.id).toBe(a.policyId);
    expect(await visible()).toEqual(['지원사업 A', '지원사업 B', '지원사업 C']);
    expect((await approve(pending.review).expect(200)).body.policyId).toBe(a.policyId);
    expect(await visible()).toEqual(['지원사업 A']);
    await published(side(ab, 'B').policyId!, a.policyId);
    await published(side(ac, 'C').policyId!, a.policyId);
    expect((await inspect(pending.review.id)).currentPublished!.raw.plcyExplnCn).toBe('새 소개');
  });

  it('A의 예전 승인본과 새 대표 대기, 즉시 전환, 후임 지정과 종료를 구분한다', async () => {
    const items = await setup('ABC');
    await collect('youthcenter', [youth('A', { plcyExplnCn: '새 소개' }), youth('B'), youth('C')]);
    const ab = await confirm(pair(items, 'A', 'B'), 'A');
    const a = side(ab, 'A');
    expect(a.latestSource.contentHash).not.toBe(a.currentPublished!.contentHash);
    expect(a.group).toMatchObject({ revision: 1, pendingRepresentativeContentHash: a.latestSource.contentHash,
      representativePolicyId: null });
    expect(a.group!.history).toMatchObject([{ before: null, after: { status: 'ACTIVE' } }]);
    const ac = await confirm(pair(items, 'A', 'C'), 'A');
    const expandedGroup = ac.left.group!;
    expect(expandedGroup).toMatchObject({ id: a.groupId, revision: 2 });
    const bId = side(ab, 'B').policyId!;
    const cId = side(ac, 'C').policyId!;
    expect(await visible()).toEqual(['지원사업 A', '지원사업 B', '지원사업 C']);
    await published(bId, null);
    await published(cId, null);
    const path = groupPath + '/' + expandedGroup.id;
    const set = { action: 'SET_REPRESENTATIVE', revision: expandedGroup.revision, ...rep(ab, 'B') };
    await decide(path, { ...set, representativeContentHash: '0'.repeat(64) }).expect(409);
    const switched = (await decide(path, set).expect(200)).body;
    expect(switched).toMatchObject({ revision: 3, pendingRepresentativeContentHash: null, representativePolicyId: bId });
    await decide(path, set).expect(409).expect(({ body }) => expect(body.code).toBe('DUPLICATE_STALE'));
    expect(await visible()).toEqual(['지원사업 B']);
    expect(await visible('지원사업 C')).toEqual([]);
    await published(a.policyId!, bId);
    await published(bId, null);
    await published(cId, bId);

    const remove = { action: 'REMOVE_MEMBER', revision: 3, sourcePolicyId: side(ab, 'B').sourcePolicyId };
    await decide(path, remove).expect(400);
    await decide(path, { ...remove, ...rep(ab, 'B') }).expect(409);
    await decide(path, { ...remove, ...rep(ac, 'C') }).expect(200);
    // 같은 요청에서 A는 숨김, B는 소속 해제, C는 대표 노출로 나뉨
    expect(await db.query('SELECT external_id, duplicate_group_id, duplicate_hidden FROM source_policies ORDER BY external_id'))
      .toEqual([
        { external_id: 'A', duplicate_group_id: expandedGroup.id, duplicate_hidden: true },
        { external_id: 'B', duplicate_group_id: null, duplicate_hidden: false },
        { external_id: 'C', duplicate_group_id: expandedGroup.id, duplicate_hidden: false },
      ]);
    expect(await visible()).toEqual(['지원사업 B', '지원사업 C']);
    await published(a.policyId!, cId);
    await published(bId, null);
    for (const id of [ab.id, pair(items, 'B', 'C').id]) {
      const unlinked = await detail(id);
      expect(unlinked.state).toBe('UNLINKED');
      expect(unlinked.history.at(-1)).toMatchObject({ action: 'REMOVE_MEMBER', actor: testAdminValues.ADMIN_USERNAME, reason });
    }
    await decide(path, { ...remove, revision: 4, sourcePolicyId: a.sourcePolicyId }).expect(200);
    const closed = await group(expandedGroup.id);
    expect(closed).toMatchObject({ status: 'CLOSED', revision: 5, members: [], representativeSourcePolicyId: null });
    expect(closed.history).toHaveLength(5);
    expect(await visible()).toEqual(['지원사업 A', '지원사업 B', '지원사업 C']);
    await published(a.policyId!, null);
    await decide(path, { ...set, revision: 5 }).expect(409);
  });

  it('기존 대표 B와 합류 대상 C를 보여주고 내부 미판정 쌍을 미확인에서 제외한다', async () => {
    const items = await setup('ABC');
    const ab = await confirm(pair(items, 'A', 'B'), 'B');
    const ac = await detail(pair(items, 'A', 'C').id);
    expect(side(ac, 'C').groupId).toBeNull();
    expect(ac.groupRepresentatives).toEqual([{ groupId: ab.left.groupId, sourcePolicyId: side(ab, 'B').sourcePolicyId,
      contentHash: side(ab, 'B').latestSource.contentHash, latestRaw: side(ab, 'B').latestSource.raw,
      publishedRaw: side(ab, 'B').currentPublished!.raw }]);
    expect(await visible()).toEqual(['지원사업 B', '지원사업 C']);
    await confirm(ac, 'A');
    expect(await visible()).toEqual(['지원사업 A']);
    await published(side(ab, 'B').policyId!, side(ab, 'A').policyId);
    await published(side(ac, 'C').policyId!, side(ab, 'A').policyId);
    const bc = pair(items, 'B', 'C');
    expect(await list('?state=PENDING')).toHaveLength(0);
    expect(await list('?state=SAME_GROUP')).toMatchObject([{ id: bc.id, decision: 'UNDECIDED' }]);
    await decide(base + '/' + bc.id, { action: 'MARK_DISTINCT', revision: 1 }).expect(409);
    const path = base + '/' + ab.id;
    await decide(path, { action: 'REOPEN', revision: ab.revision }).expect(400);
    expect((await detail(ab.id)).revision).toBe(ab.revision);

    // 재수집으로 A-B의 근거가 바뀌면 C로 필터링한 목록에서도 같은 그룹의 B-C가 대기로 표시
    await collect('youthcenter', [youth('A'), youth('B', { addAplyQlfcCndCn: '거주 제한' }), youth('C')]);
    const recheck = await detail(ab.id);
    expect(recheck).toMatchObject({ state: 'REVIEW_REQUIRED', decision: 'SAME', left: { groupId: ab.left.groupId } });
    expect(recheck.history.at(-1)).toMatchObject({ action: 'EVIDENCE_CHANGED', actor: null });
    expect(await list('?state=PENDING&sourcePolicyId=' + side(ac, 'C').sourcePolicyId)).toMatchObject([{ id: bc.id }]);
    await decide(path, { action: 'CONFIRM_SAME', revision: recheck.revision }).expect(200);
    expect((await detail(bc.id)).state).toBe('SAME_GROUP');
    expect(await visible()).toEqual(['지원사업 A']);
  });

  it('두 그룹을 합치면 기존 별개 판정의 이력을 보존하고 선택한 대표의 그룹만 유지한다', async () => {
    const rows = await setup('ABCD');
    const ab = await confirm(pair(rows, 'A', 'B'), 'B');
    const cd = await confirm(pair(rows, 'C', 'D'), 'D');
    const ac = await detail(pair(rows, 'A', 'C').id);
    expect(ac.groupRepresentatives).toHaveLength(2);
    expect(side(ac, 'C').groupId).toBe(cd.left.groupId);
    const path = base + '/' + ac.id;
    const merge = { ...confirmBody(ac, 'A'), ...rep(cd, 'D') };
    await decide(path, { ...merge, groupRevisions: merge.groupRevisions.map((g) => ({ ...g, revision: 2 })) }).expect(409);
    const bd = pair(rows, 'B', 'D');
    const previous = (await decide(base + '/' + bd.id, {
      action: 'MARK_DISTINCT', revision: bd.revision, reason: '처음에는 별개 모집으로 판단',
    }).expect(200)).body;
    // 그룹 버전이 맞지 않으면 이전 판단도 건드리지 않음
    await decide(path, { ...merge, groupRevisions: [] }).expect(409)
      .expect(({ body }) => expect(body.code).toBe('DUPLICATE_STALE'));
    expect(await detail(bd.id)).toEqual(previous);

    const result = (await decide(path, merge).expect(200)).body;
    expect(result.history).toMatchObject([{ action: 'CONFIRM_SAME' }]);
    const updated = await detail(bd.id);
    expect(updated).toMatchObject({ decision: 'SAME', state: 'CONFIRMED', revision: previous.revision + 1 });
    expect(updated.history.slice(0, -1)).toEqual(previous.history);
    expect(updated.history.at(-1)).toMatchObject({
      action: 'GROUP_MERGE', relationId: ac.id, actor: testAdminValues.ADMIN_USERNAME,
      reason, at: result.history[0].at, evidence: previous.evidence,
      before: { decision: 'DISTINCT', needsReview: false }, after: { decision: 'SAME', needsReview: false },
    });
    // 직접 판정하지 않은 미판정 쌍과 이미 동일한 쌍의 이력은 그대로 유지
    expect(await detail(pair(rows, 'B', 'C').id)).toMatchObject({
      decision: 'UNDECIDED', state: 'SAME_GROUP', revision: 1, history: [],
    });
    expect((await detail(ab.id)).history).toEqual(ab.history);
    await decide(base + '/' + bd.id, { action: 'MARK_DISTINCT', revision: previous.revision }).expect(409)
      .expect(({ body }) => expect(body.code).toBe('DUPLICATE_STALE'));
    const closed = await group(ab.left.groupId!);
    expect(closed).toMatchObject({ status: 'CLOSED', members: [], revision: 2,
      representativeSourcePolicyId: null, pendingRepresentativeContentHash: null });
    expect(closed.history.at(-1)).toMatchObject({ retainedGroupId: cd.left.groupId,
      before: { memberIds: ab.left.group!.members.map((member) => member.sourcePolicyId) },
      after: { status: 'CLOSED', memberIds: [] } });
    const merged = await group(cd.left.groupId!);
    expect(merged.members).toHaveLength(4);
    expect(merged.members.every((member) => member.groupId === cd.left.groupId)).toBe(true);
    const ids = merged.members.map((member) => member.sourcePolicyId);
    expect(ids).toEqual([...new Set(ids)].sort());
    expect(await visible()).toEqual(['지원사업 D']);
  });

  it('같은 쌍의 별개 판정과 연결 해제를 각각 동일로 직접 변경하고 한 번씩만 기록한다', async () => {
    const [row] = await setup('AB');
    const path = base + '/' + row.id;
    await decide(path, { action: 'MARK_DISTINCT', revision: row.revision }).expect(200);
    const ab = await confirm(row, 'A');
    expect(ab).toMatchObject({ revision: 3, decision: 'SAME', history: [
      { action: 'MARK_DISTINCT' }, { action: 'CONFIRM_SAME', before: { decision: 'DISTINCT' } },
    ] });
    await decide(path, { action: 'CONFIRM_SAME', revision: ab.revision }).expect(409);
    await decide(groupPath + '/' + ab.left.groupId, {
      action: 'REMOVE_MEMBER', revision: ab.left.group!.revision, sourcePolicyId: side(ab, 'B').sourcePolicyId,
    }).expect(200);
    const restored = await confirm(row, 'B');
    expect(restored).toMatchObject({ decision: 'SAME', revision: 5 });
    expect(restored.history).toHaveLength(4);
    expect(restored.history.at(-1)).toMatchObject({ action: 'CONFIRM_SAME', before: { decision: 'UNLINKED' } });
  });

  it('재편입할 때 여러 연결 해제를 함께 갱신하고 그룹 밖의 관계와 자동 재검수는 유지한다', async () => {
    const rows = await setup('ABCDE');
    const ab = await confirm(pair(rows, 'A', 'B'), 'A');
    const ac = await confirm(pair(rows, 'A', 'C'), 'A');
    const ad = await confirm(pair(rows, 'A', 'D'), 'A');
    await decide(groupPath + '/' + ad.left.groupId, {
      action: 'REMOVE_MEMBER', revision: ad.left.group!.revision, sourcePolicyId: side(ad, 'D').sourcePolicyId,
    }).expect(200);

    // A의 변경은 A-B와 A-C의 자동 재검수를 발생시키고 B-D와 C-D의 해제 근거는 유지
    await collect('youthcenter', [youth('A', { addAplyQlfcCndCn: '자격 변경' }), ...[...'BCDE'].map((id) => youth(id))]);
    const outside = pair(rows, 'D', 'E');
    await decide(base + '/' + outside.id, { action: 'MARK_DISTINCT', revision: outside.revision }).expect(200);
    const before = await detail(outside.id);
    const recheck = await detail(ab.id);
    expect(recheck.state).toBe('REVIEW_REQUIRED');
    const result = await confirm(ad, 'D');
    expect(result.left.group!.members).toHaveLength(4);
    expect(result.left.groupId).toBe(ab.left.groupId);
    for (const name of ['B', 'C']) {
      const relation = await detail(pair(rows, name, 'D').id);
      expect(relation).toMatchObject({ revision: 3, decision: 'SAME', history: [
        { action: 'REMOVE_MEMBER' },
        { action: 'GROUP_MERGE', relationId: ad.id, before: { decision: 'UNLINKED' }, after: { decision: 'SAME' } },
      ] });
    }
    expect((await detail(ab.id)).history).toEqual(recheck.history);
    expect((await detail(ac.id)).state).toBe('REVIEW_REQUIRED');
    const unchanged = await detail(outside.id);
    expect(unchanged.decision).toBe('DISTINCT');
    expect(unchanged.history).toEqual(before.history);
    expect(unchanged.revision).toBe(before.revision);
  });

  it('병합에 따른 간접 판단 저장이 실패하면 그룹, 직접 판단과 기존 이력을 모두 롤백한다', async () => {
    const rows = await setup('ABC');
    await confirm(pair(rows, 'A', 'B'), 'B');
    const bc = pair(rows, 'B', 'C');
    await decide(base + '/' + bc.id, { action: 'MARK_DISTINCT', revision: bc.revision }).expect(200);
    const ac = await detail(pair(rows, 'A', 'C').id);
    const previous = await detail(bc.id);
    await db.query(`ALTER TABLE policy_duplicate_relations ADD CONSTRAINT test_merge_rollback
      CHECK (history->-1->>'action' IS DISTINCT FROM 'GROUP_MERGE')`);
    try {
      await decide(base + '/' + ac.id, confirmBody(ac, 'C')).expect(500);
    } finally {
      await db.query('ALTER TABLE policy_duplicate_relations DROP CONSTRAINT test_merge_rollback');
    }
    expect(await detail(ac.id)).toEqual(ac);
    expect(await detail(bc.id)).toEqual(previous);
    expect(await visible()).toEqual(['지원사업 B', '지원사업 C']);
  });

  it('별개 판단과 회차 보류를 실제 온통청년과 정부24 표본에서 구분한다', async () => {
    type Example = { case: string; left: { raw: YouthCenterRawPolicy; id: string };
      right: { raw: Gov24Row; detail: Gov24Row; conditions: Gov24Row; id: string } };
    const data: Example[] = JSON.parse(readFileSync(
      resolve(__dirname, '../../../../docs/api-research/mvp4/comparison/reviewed-cases.json'), 'utf8'));
    const samples = ['D1', 'U1'].map((name) => data.find((s) => s.case === name)!);
    await collect('youthcenter', samples.map((s) => transformYouthCenterCollectionPolicy(s.left.raw, new Map())));
    await collect('gov24', samples.map(({ right }) => transformGov24CollectionPolicy({
      serviceList: right.raw, serviceDetail: right.detail, supportConditions: right.conditions,
    })));
    const items = await list('?source=gov24');
    const [birth, pass] = samples.map((s) => pair(items, s.left.id, s.right.id));
    await decide(base + '/' + birth.id, { action: 'MARK_DISTINCT', revision: 1, reason: ' 익산시와 부산 중구의 별도 모집 ' })
      .expect(200).expect(({ body }) => expect(body.history[0].reason).toBe('익산시와 부산 중구의 별도 모집'));
    expect(await list('?source=youthcenter')).toMatchObject([{ id: pass.id, state: 'PENDING' }, { id: birth.id, state: 'DISTINCT' }]);
    expect(await list('?source=gov24&state=DISTINCT')).toMatchObject([{ id: birth.id }]);
    expect(await list('?page=2&limit=50')).toEqual([]);
    expect((await detail(pass.id)).history).toEqual([]);
  });

  it('같은 버전의 경쟁 요청 한 건만 반영하고 재수집으로 근거가 바뀌면 대기로 되돌린다', async () => {
    const [row] = await setup('AB', '');
    const path = base + '/' + row.id;
    const requests = await Promise.all([1, 2].map(() => decide(path, { action: 'MARK_DISTINCT', revision: 1 })));
    expect(requests.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await detail(row.id)).history).toHaveLength(1);
    await collect('youthcenter', [youth('A', { addAplyQlfcCndCn: '지역' }), youth('B')]);
    expect(await detail(row.id)).toMatchObject({ state: 'PENDING', revision: 3,
      history: [{ action: 'MARK_DISTINCT' }, { action: 'EVIDENCE_CHANGED', before: { decision: 'DISTINCT' } }] });
    await collect('youthcenter', [youth('A', { refUrlAddr1: null }), youth('B')]);
    expect(await list()).toHaveLength(0);
    expect(await list('?state=INACTIVE')).toMatchObject([{ id: row.id, revision: 4 }]);
    await decide(path, { action: 'REOPEN', revision: 4 }).expect(400);
    await decide(path, confirmBody(await detail(row.id), 'A')).expect(409);
    expect((await detail(row.id)).state).toBe('INACTIVE');
    await collect('youthcenter', [youth('A'), youth('B')]);
    expect(await list()).toMatchObject([{ id: row.id, state: 'PENDING', revision: 5 }]);
  });

  it('다른 두 쌍이 동시에 한 원본을 편입하면 그룹 구성 불일치로 한 요청만 확정한다', async () => {
    const rows = await setup('ABC');
    const a = await detail(pair(rows, 'A', 'B').id);
    const b = await detail(pair(rows, 'A', 'C').id);
    const results = await Promise.all([a, b].map((row) => decide(base + '/' + row.id, confirmBody(row, 'A'))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body.code).toBe('DUPLICATE_STALE');
    expect(await db.query('SELECT count(DISTINCT duplicate_group_id)::int AS groups, count(duplicate_group_id)::int AS members FROM source_policies'))
      .toEqual([{ groups: 1, members: 2 }]);
  });

  it('전역 잠금 5초를 넘기면 503을 반환하고 그룹과 판단을 남기지 않는다', async () => {
    const [row] = await setup('AB');
    const input = confirmBody(await detail(row.id), 'A');
    await db.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(202610180003)');
      await decide(base + '/' + row.id, input).expect(503)
        .expect(({ body }) => expect(body.code).toBe('SERVICE_UNAVAILABLE'));
    });
    expect(await detail(row.id)).toMatchObject({ revision: 1, history: [], left: { groupId: null } });
  });

  it('그룹 저장 뒤 관계 갱신을 DB가 거부하면 소속, 노출과 이력을 모두 롤백한다', async () => {
    const [row] = await setup('AB');
    const before = await detail(row.id);
    // 이번 임시 스키마에만 관계 쓰기 실패를 주입
    await db.query("ALTER TABLE policy_duplicate_relations ADD CONSTRAINT test_rollback CHECK (decision <> 'SAME')");
    try {
      const result = await decide(base + '/' + row.id, confirmBody(before, 'A')).expect(500);
      expect(result.body).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: '서버 내부 오류가 발생했습니다.' });
    } finally {
      await db.query('ALTER TABLE policy_duplicate_relations DROP CONSTRAINT test_rollback');
    }
    expect(await detail(row.id)).toEqual(before);
    expect(await db.query('SELECT count(*)::int AS total FROM policy_duplicate_groups')).toEqual([{ total: 0 }]);
    expect(await visible()).toEqual(['지원사업 A', '지원사업 B']);
  });

  it('수집이 관계 근거를 바꾸는 동안 들어온 구버전 결정은 수집 확정 뒤 거부한다', async () => {
    const [row] = await setup('AB');
    const input = confirmBody(await detail(row.id), 'B');
    const runner = db.createQueryRunner();
    let response: Promise<number> | undefined;
    try {
      await writer.runCollectionTransaction(runner, {
        source: 'youthcenter', policies: [youth('A', { addAplyQlfcCndCn: '자격 변경' }), youth('B')],
        collectedAt: new Date(),
        saveRunResult: async (manager) => {
          // 실제 HTTP 결정이 수집 트랜잭션의 전역 잠금에서 대기할 때까지 확인
          response = decide(base + '/' + row.id, input).then((res) => res.status);
          for (let attempt = 0; attempt < 100; attempt++) {
            const waiting = await manager.query(`SELECT pid FROM pg_locks WHERE NOT granted
              AND locktype='advisory' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
            if (waiting.length) return;
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          throw new Error('수집 저장 잠금에서 대기하는 관리자 요청을 찾지 못했습니다.');
        },
      });
    } finally { await runner.release(); }
    expect(await response).toBe(409);
    expect(await detail(row.id)).toMatchObject({ revision: 2, decision: 'UNDECIDED',
      left: { groupId: null }, right: { groupId: null }, history: [{ action: 'EVIDENCE_CHANGED' }] });
  });

  it('시간 동률인 28쌍을 ID 순서로 나누고 미승인 하위 원본을 숨긴다', async () => {
    const rows = await setup('ABCDEFGH', 'BC');
    const second = await list('?page=2');
    expect(rows).toHaveLength(20);
    expect(second).toHaveLength(8);
    const all = [...rows, ...second];
    const ids = all.map((pair) => pair.id);
    expect(ids).toEqual([...new Set(ids)].sort());
    const ad = await confirm(pair(all, 'A', 'D'), 'A');
    expect(await db.query('SELECT external_id, duplicate_hidden FROM source_policies WHERE duplicate_group_id=$1 ORDER BY external_id',
      [ad.left.groupId])).toEqual([{ external_id: 'A', duplicate_hidden: false }, { external_id: 'D', duplicate_hidden: true }]);
    expect(await visible()).toEqual(['지원사업 B', '지원사업 C']);

    // 승인 대기 중인 대표를 빼면 남은 원본의 숨김과 그룹의 대기 해시도 함께 해제
    const pending = ad.left.group!;
    expect(pending.pendingRepresentativeContentHash).toBe(side(ad, 'A').latestSource.contentHash);
    const result = await decide(groupPath + '/' + pending.id, {
      action: 'REMOVE_MEMBER', revision: pending.revision, sourcePolicyId: pending.representativeSourcePolicyId,
    }).expect(200);
    expect(result.body).toMatchObject({ status: 'CLOSED', members: [], revision: 2,
      representativeSourcePolicyId: null, pendingRepresentativeContentHash: null });
    expect(await db.query('SELECT external_id, duplicate_group_id, duplicate_hidden FROM source_policies WHERE external_id = ANY($1) ORDER BY external_id',
      [['A', 'D']])).toEqual([
      { external_id: 'A', duplicate_group_id: null, duplicate_hidden: false },
      { external_id: 'D', duplicate_group_id: null, duplicate_hidden: false },
    ]);
  });

  it('인증, Origin, JSON, 크기, UUID, 사유와 필수 필드를 검증한다', async () => {
    const [row] = await setup('AB');
    const path = base + '/' + row.id;
    const post = () => http().post(path + '/decision').set('Cookie', cookie);
    await http().get(base).expect(401).expect('Cache-Control', 'no-store');
    await http().get(groupPath + '/' + randomUUID()).expect(401);
    await post().send({}).expect(403);
    await post().set('Origin', origin).send('text').expect(415);
    await post().set('Origin', origin).send({ reason: 'a'.repeat(16384) }).expect(413);
    for (const query of ['?page=0', '?limit=10', '?state=X', '?source=test', '?page=1&page=2', '?field=x', '/bad-id']) {
      await get(base + query).expect(400);
    }
    for (const prefix of [base, groupPath]) {
      await get(prefix + '/' + randomUUID()).expect(404).expect(({ body }) => expect(body.code).toBe('DUPLICATE_NOT_FOUND'));
    }
    const input = confirmBody(await detail(row.id), 'A');
    for (const action of ['REOPEN', 'GROUP_MERGE']) {
      await decide(path, { action, revision: row.revision }).expect(400);
    }
    for (const invalid of [{ reason: ' ' }, { reason: 'a'.repeat(1001) }, { revision: 0 },
      { representativeContentHash: undefined }, { groupRevisions: undefined }, { actor: '임의 사용자' }]) {
      await decide(path, { ...input, ...invalid }).expect(400);
    }
    expect((await detail(row.id)).revision).toBe(1);
  });
});
