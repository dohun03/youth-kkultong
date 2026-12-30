import { request as httpRequest } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { PolicyReviewApprovalService } from '../../src/modules/policies/services/reviews/policy-review-approval.service';
import { PolicyReviewsBatchService } from '../../src/modules/policies/services/reviews/policy-reviews-batch.service';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import request from 'supertest';
import { loadEnvironment } from '../../src/common/environment';
import * as database from '../../src/database/data-source';
import { createApplication } from '../../src/main';
import { AdminCookieService } from '../../src/modules/admin/services/admin-cookie.service';
import { Policy } from '../../src/modules/policies/entities/policy.entity';
import { PolicyReview } from '../../src/modules/policies/entities/policy-review.entity';
import { SourcePolicy } from '../../src/modules/policies/entities/source-policy.entity';
import { PolicyRepository } from '../../src/modules/policies/repositories/policy.repository';
import { PolicyReviewRepository } from '../../src/modules/policies/repositories/policy-review.repository';
import { transformYouthCenterCollectionPolicy } from '../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';
import type { YouthCenterRawPolicy } from '../../src/modules/ingestion/sources/youth-center/youth-center-response.schema';
import { testAdminValues } from '../helpers/admin';
import { clearPolicyTables, createCollectionWriter, seedMigratedPolicies } from '../helpers/policy-collection';

const routes = ['batch-approve', 'batch-reject', 'batch-status'] as const;
type Route = typeof routes[number];
const origin = testAdminValues.ADMIN_WEB_ORIGIN;

/** 줄바꿈과 중첩 미확인 필드를 포함한 검수 원문 준비 */
function raw(externalId: string, title = '검수할 변경 내용', inqCnt = '10'): YouthCenterRawPolicy {
  return { plcyNo: externalId, plcyNm: title, inqCnt, plcyExplnCn: ' 설명\n ',
    unknown: { nested: [null, false, ' 원문 '] } };
}

/** 실제 관리자 Guard와 PostgreSQL을 연결해 승인 및 거절의 HTTP 계약 검증 */
describe('관리자 일괄 검수와 상태 재조회 HTTP API', () => {
  const schema = `mvp3_step12_test_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource;
  let connection: DataSource;
  let app: INestApplication;
  let cookie: string;
  let schemaCreated = false;
  let requestTime = Date.now();

  beforeAll(async () => {
    const environment = loadEnvironment();
    admin = database.createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    connection = database.createDataSource(environment).setOptions({ schema,
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
    const factory = jest.spyOn(database, 'createDataSource').mockReturnValue(connection);
    // 요청 제한 미들웨어가 보관할 시계도 사례마다 조절하는 시각을 참조하도록 연결
    const originalNow = Date.now;
    Date.now = () => requestTime;
    try { app = await createApplication(testAdminValues); } finally {
      Date.now = originalNow;
      factory.mockRestore();
    }
    await connection.runMigrations();
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(async () => {
    await clearPolicyTables(connection);
    // 매 사례의 호출 제한과 인증 쿠키가 같은 시각을 사용하도록 준비
    requestTime += 60001;
    jest.spyOn(Date, 'now').mockImplementation(() => requestTime);
    cookie = app.get(AdminCookieService).issue().cookie.split(';')[0];
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (app) await app.close(); } finally {
      try { if (connection?.isInitialized) await connection.destroy(); } finally {
        try { if (schemaCreated && admin?.isInitialized) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
        finally { if (admin?.isInitialized) await admin.destroy(); }
      }
    }
  });

  /** 실제 수집 저장 서비스로 원본과 후보를 확정 */
  async function collect(values: YouthCenterRawPolicy[]): Promise<void> {
    const runner = connection.createQueryRunner();
    try {
      await runner.connect();
      await createCollectionWriter(loadEnvironment()).runCollectionTransaction(runner, {
        source: 'youthcenter',
        policies: values.map((value) => transformYouthCenterCollectionPolicy(value, new Map())),
        collectedAt: new Date(),
      });
    } finally {
      try { if (runner.isTransactionActive) await runner.rollbackTransaction(); }
      finally { await runner.release(); }
    }
  }

  /** 실제 수집으로 여러 신규 또는 변경 후보를 생성 */
  async function seed(count = 3, changed = false) {
    const values = Array.from({ length: count }, () => raw(randomUUID()));
    if (changed) await seedMigratedPolicies(connection, values.map((item) => ({ ...item, plcyNm: '이전 공개본' })));
    await collect(values);
    const rows = await connection.getRepository(PolicyReview).find({ where: { status: 'PENDING' }, order: { id: 'ASC' } });
    return rows.map(({ id, contentHash, baseContentHash }) => ({ id, contentHash, baseContentHash }));
  }
  /** 세 경로의 정상 요청 본문 구성 */
  function bodyFor(route: Route, items: Awaited<ReturnType<typeof seed>>) {
    if (route === 'batch-status') return { ids: items.map((item) => item.id) };
    return { items, ...(route === 'batch-reject' ? { reason: ' 공통 거절 사유 ' } : { confirmYouthRelevance: true }) };
  }
  /** 인증과 Origin을 지정한 실제 HTTP POST */
  function post(route: Route, body: unknown, auth: string | null = cookie, source: string | null = origin) {
    const pending = request(app.getHttpServer()).post(`/api/v1/admin/reviews/${route}`).type('json');
    if (auth !== null) pending.set('Cookie', auth);
    if (source !== null) pending.set('Origin', source);
    return body === undefined ? pending : pending.send(JSON.stringify(body));
  }
  /** 전체 업무 자료의 요청 전후 보존 확인 */
  async function state() {
    return {
      sources: await connection.getRepository(SourcePolicy).find({ order: { id: 'ASC' } }),
      reviews: await connection.getRepository(PolicyReview).find({ order: { id: 'ASC' } }),
      policies: await connection.getRepository(Policy).find({ order: { id: 'ASC' } }),
    };
  }

  it('전역 잠금 5초 초과는 개별 503과 일괄 해당 항목만 미반영으로 반환한다', async () => {
    const [single, first, next] = await seed();
    const blocker = connection.createQueryRunner();
    await blocker.startTransaction();
    try {
      await blocker.query('SELECT pg_advisory_xact_lock(202610180003)');
      const start = performance.now();
      // 두 요청의 전역 잠금 대기와 일괄 두 번째 후보의 독립 처리를 함께 확인
      const batch = post('batch-reject', bodyFor('batch-reject', [first, next])).then((response) => response);
      const individual = await request(app.getHttpServer()).post(`/api/v1/admin/reviews/${single.id}/approve`)
        .set('Cookie', cookie).set('Origin', origin)
        .send({ confirmYouthRelevance: true, contentHash: single.contentHash, baseContentHash: single.baseContentHash });
      expect(individual.status).toBe(503);
      expect(individual.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: expect.stringContaining('반영되지') });
      expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
      // 첫 항목의 대기 제한은 5초, 다음 항목에는 별도의 5초가 주어짐
      await delay(250);
      await blocker.commitTransaction();
      const response = await batch;
      expect(response.status).toBe(200);
      expect(response.body.items).toMatchObject([
        { id: first.id, outcome: 'FAILED', code: 'SERVICE_UNAVAILABLE', message: expect.stringContaining('반영되지') },
        { id: next.id, outcome: 'SUCCESS' },
      ]);
      const after = await state();
      expect(after.reviews.map(({ status }) => status)).toEqual(['PENDING', 'PENDING', 'REJECTED']);
      expect(after.policies).toHaveLength(0);
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release();
    }
  }, 15_000);

  for (const route of routes) {
    describe(route, () => {
      it.each(['없음', '변조', '중복', '만료'] as const)('인증 %s는 잘못된 입력 검사와 DB 접근 전에 거부한다', async (mode) => {
        const items = await seed(); const before = await state();
        const read = jest.spyOn(app.get(PolicyReviewRepository), 'findBatchStatus');
        const write = jest.spyOn(app.get(PolicyReviewRepository), 'findReviewForUpdate');
        let auth: string | null = null;
        if (mode === '변조') auth = `${cookie}tampered`;
        if (mode === '중복') auth = `${cookie}; ${cookie}`;
        if (mode === '만료') { auth = cookie; requestTime += 28800000; }
        const response = await post(route, { invalid: true }, auth).expect(401);
        expect(response.body.code).toBe('ADMIN_UNAUTHORIZED');
        expect(response.headers['cache-control']).toBe('no-store');
        expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        expect(await state()).toEqual(before);
      });
      it.each([null, 'https://attacker.example', `${origin}/`])('Origin %s는 상태 조회를 포함해 403이다', async (source) => {
        const items = await seed(); const before = await state();
        const read = jest.spyOn(app.get(PolicyReviewRepository), 'findBatchStatus');
        const write = jest.spyOn(app.get(PolicyReviewRepository), 'findReviewForUpdate');
        await post(route, bodyFor(route, items), cookie, source).expect(403);
        expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        expect(await state()).toEqual(before);
      });
      it.each(['없음', 'NULL', '빈 배열', '101건', '중복', '대소문자 중복', '추가 속성', '잘못된 UUID'] as const)('%s는 전체 400이며 업무 SELECT와 쓰기가 없다', async (mode) => {
        const items = await seed(); const before = await state();
        let body: unknown = bodyFor(route, items);
        if (mode === '없음') body = undefined;
        if (mode === 'NULL') body = null;
        if (mode === '빈 배열') body = bodyFor(route, []);
        if (mode === '101건') body = bodyFor(route, Array.from({ length: 101 }, () => ({ ...items[0], id: randomUUID() })));
        if (mode === '중복') body = bodyFor(route, [items[0], items[0]]);
        if (mode === '대소문자 중복') body = bodyFor(route, [items[0], { ...items[0], id: items[0].id.toUpperCase() }]);
        if (mode === '추가 속성') body = { ...bodyFor(route, items), reviewedBy: 'forged' };
        if (mode === '잘못된 UUID') body = bodyFor(route, [items[0], { ...items[1], id: 'invalid' }]);
        const read = jest.spyOn(app.get(PolicyReviewRepository), 'findBatchStatus');
        const write = jest.spyOn(app.get(PolicyReviewRepository), 'findReviewForUpdate');
        await post(route, body).expect(400);
        expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        expect(await state()).toEqual(before);
      });
      it('정확히 64KiB는 처리하고 1바이트 초과, 압축과 JSON 외 형식을 거부한다', async () => {
        const items = await seed(1); const json = JSON.stringify(bodyFor(route, items));
        const bytes = Buffer.byteLength(json);
        const url = `/api/v1/admin/reviews/${route}`;
        const valid = await request(app.getHttpServer()).post(url).set('Cookie', cookie).set('Origin', origin).type('json')
          .send(json + ' '.repeat(65536 - bytes)).expect(200);
        expect(valid.headers['cache-control']).toBe('no-store');
        const before = await state();
        await request(app.getHttpServer()).post(url).set('Cookie', cookie).set('Origin', origin).type('json')
          .send(json + ' '.repeat(65537 - bytes)).expect(413);
        await request(app.getHttpServer()).post(url).set('Cookie', cookie).set('Origin', origin).type('json')
          .set('Content-Encoding', 'gzip').send(gzipSync(json)).expect(415);
        await request(app.getHttpServer()).post(url).set('Cookie', cookie).set('Origin', origin).type('text').send(json).expect(415);
        await request(app.getHttpServer()).post(url).set('Cookie', cookie).set('Origin', origin).type('json').send('{').expect(400);
        expect(await state()).toEqual(before);
      });
    });
  }

  it.each(['batch-approve', 'batch-reject'] as const)('%s는 유효한 100건을 정규화하고 처리자와 공통 사유를 저장한다', async (route) => {
    const items = await seed(100, true);
    const input = items.map((item) => ({ ...item, id: item.id.toUpperCase() }));
    const body = { items: input, ...(route === 'batch-reject' ? { reason: '가'.repeat(1000) } : { confirmYouthRelevance: true }) };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(16384);
    const response = await post(route, body).expect(200);
    expect(response.body.summary).toEqual({ total: 100, success: 100, conflict: 0, failed: 0, unknown: 0 });
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual(items.map((item) => item.id));
    const rows = await connection.getRepository(PolicyReview).find();
    expect(rows.every((row) => row.reviewedBy === testAdminValues.ADMIN_USERNAME)).toBe(true);
    if (route === 'batch-reject') expect(rows.every((row) => row.rejectionReason === '가'.repeat(1000))).toBe(true);
  });

  it.each(['batch-approve', 'batch-reject'] as const)('%s는 일부 또는 전체 업무 실패에도 항목별 200 결과를 반환한다', async (route) => {
    const items = await seed();
    items[1].contentHash = '0'.repeat(64); items[2].id = randomUUID();
    const response = await post(route, bodyFor(route, items)).expect(200);
    expect(response.body.items.map((item: { outcome: string }) => item.outcome)).toEqual(['SUCCESS', 'CONFLICT', 'FAILED']);
    expect(response.body.summary).toEqual({ total: 3, success: 1, conflict: 1, failed: 1, unknown: 0 });
    const allFailed = await post(route, bodyFor(route, items)).expect(200);
    expect(allFailed.body.summary).toEqual({ total: 3, success: 0, conflict: 2, failed: 1, unknown: 0 });
  });

  it('상태 재조회는 한 SELECT로 모든 상태와 없는 ID를 요청 순서로 반환하고 자료를 보존한다', async () => {
    const items = await seed(4);
    await post('batch-approve', { confirmYouthRelevance: true, items: [items[0]] }).expect(200);
    await post('batch-reject', { items: [items[1]], reason: ' 사유 ' }).expect(200);
    const old = await connection.getRepository(PolicyReview).findOneByOrFail({ id: items[2].id });
    const source = await connection.getRepository(SourcePolicy).findOneByOrFail({ id: old.sourcePolicyId });
    const values = await connection.getRepository(SourcePolicy).find();
    await collect(values.map((row) => ({ ...row.rawJson, plcyNo: row.externalId,
      plcyNm: row.id === source.id ? '새 변경' : row.rawJson.plcyNm } as YouthCenterRawPolicy)));
    const before = await state(); const missing = randomUUID();
    const ids = [items[3].id, missing, items[1].id, items[2].id, items[0].id];
    const queries: string[] = [];
    jest.spyOn(connection.logger, 'logQuery').mockImplementation((sql) => { queries.push(sql); });
    const response = await post('batch-status', { ids: ids.map((id) => id.toUpperCase()) }).expect(200);
    expect(queries).toHaveLength(1); expect(queries[0]).toMatch(/^SELECT /);
    expect(queries[0]).not.toContain('raw_snapshot');
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual(ids);
    expect(response.body.items.map((item: { status?: string }) => item.status)).toEqual(['PENDING', undefined, 'REJECTED', 'SUPERSEDED', 'APPROVED']);
    expect(response.body.items[1]).toEqual({ id: missing, found: false });
    expect(response.body.items[2]).toMatchObject({ found: true, reviewedBy: testAdminValues.ADMIN_USERNAME, rejectionReason: '사유' });
    expect(new Date(response.body.checkedAt).toISOString()).toBe(response.body.checkedAt);
    expect(response.body.items[0].closedAt).toBeNull();
    expect(response.body.items[0].outcome).toBeUndefined();
    expect(await state()).toEqual(before);
  });

  it('상태 조회 오류는 원문 없는 전체 오류이며 found=false나 빈 성공으로 바꾸지 않는다', async () => {
    const items = await seed();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(app.get(PolicyReviewRepository), 'findBatchStatus').mockRejectedValueOnce(Object.assign(new Error('private connection'), { code: 'ECONNRESET' }));
    const response = await post('batch-status', bodyFor('batch-status', items)).expect(503);
    expect(response.body.code).toBe('SERVICE_UNAVAILABLE'); expect(response.body.items).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain('private');
  });

  it('전체 관리자 호출 한도는 세 경로 모두 공유하며 429에 Retry-After를 제공한다', async () => {
    const items = await seed(); const before = await state();
    for (let i = 0; i < 120; i++) await request(app.getHttpServer()).get('/api/v1/admin/auth/me').set('Cookie', cookie).expect(200);
    for (const route of routes) {
      const response = await post(route, bodyFor(route, items)).expect(429);
      expect(response.headers['retry-after']).toBe('60');
    }
    expect(await state()).toEqual(before);
  });
  it.each(['batch-approve', 'batch-reject'] as const)('%s는 한 항목의 해시 오류도 첫 후보 저장 전에 거부한다', async (route) => {
    const items = await seed(); const before = await state();
    const write = jest.spyOn(app.get(PolicyReviewRepository), 'findReviewForUpdate');
    for (const broken of [{ ...items[1], contentHash: 'invalid' }, { id: items[1].id, contentHash: items[1].contentHash }]) {
      await post(route, { items: [items[0], broken], ...(route === 'batch-reject' ? { reason: '사유' } : {}) }).expect(400);
    }
    expect(write).not.toHaveBeenCalled(); expect(await state()).toEqual(before);
  });

  it.each(['', ' \n\t', '가'.repeat(1001), null, 1])('공통 사유 오류는 전체 요청을 거부한다: %#', async (reason) => {
    const items = await seed(); const before = await state();
    const write = jest.spyOn(app.get(PolicyReviewRepository), 'findReviewForUpdate');
    await post('batch-reject', { items, reason }).expect(400);
    expect(write).not.toHaveBeenCalled(); expect(await state()).toEqual(before);
  });

  it('100개의 없는 ID 상태도 한 번 조회해 요청 순서대로 반환한다', async () => {
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const response = await post('batch-status', { ids }).expect(200);
    expect(response.body.items).toEqual(ids.map((id) => ({ id, found: false })));
  });

  it('COMMIT 응답 유실은 항목 UNKNOWN이고 후속 상태 조회는 현재 승인 상태만 반환한다', async () => {
    const items = await seed(2); const runner = connection.createQueryRunner();
    const commit = runner.commitTransaction.bind(runner);
    jest.spyOn(runner, 'commitTransaction').mockImplementationOnce(async () => { await commit(); throw new Error('private COMMIT'); });
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    const response = await post('batch-approve', { confirmYouthRelevance: true, items }).expect(200); create.mockRestore();
    expect(response.body.summary).toEqual({ total: 2, success: 1, conflict: 0, failed: 0, unknown: 1 });
    expect(response.body.items[0]).toMatchObject({ outcome: 'UNKNOWN', code: 'REVIEW_OUTCOME_UNKNOWN' });
    expect(JSON.stringify(response.body)).not.toContain('private');
    const status = await post('batch-status', { ids: items.map((item) => item.id) }).expect(200);
    expect(status.body.items.every((item: { status: string; outcome?: string }) => item.status === 'APPROVED' && item.outcome === undefined)).toBe(true);
  });

  it('처리 중 상태는 PENDING이며 HTTP 연결이 끊겨도 뒤 후보를 계속 처리한다', async () => {
    const items = await seed(2);
    const approval = app.get(PolicyReviewApprovalService);
    const original = approval.approve.bind(approval);
    let ready!: () => void; let resume!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    jest.spyOn(approval, 'approve').mockImplementationOnce(async (...args) => { ready(); await gate; return original(...args); });
    const batch = app.get(PolicyReviewsBatchService); const run = batch.approve.bind(batch);
    let completed!: () => void;
    const finished = new Promise<void>((resolve) => { completed = resolve; });
    jest.spyOn(batch, 'approve').mockImplementation(async (...args) => { try { return await run(...args); } finally { completed(); } });
    const address = app.getHttpServer().address();
    const connectionRequest = httpRequest({ hostname: '127.0.0.1', port: address.port,
      path: '/api/v1/admin/reviews/batch-approve', method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' } });
    connectionRequest.on('error', () => {});
    connectionRequest.end(JSON.stringify({ items, confirmYouthRelevance: true }));
    try {
      await started;
      const status = await post('batch-status', { ids: items.map((item) => item.id) }).expect(200);
      expect(status.body.items.every((item: { status: string }) => item.status === 'PENDING')).toBe(true);
      const closed = new Promise<void>((resolve) => connectionRequest.once('close', resolve));
      connectionRequest.destroy(); await closed;
    } finally { resume(); connectionRequest.destroy(); }
    await finished;
    const status = await post('batch-status', { ids: items.map((item) => item.id) }).expect(200);
    expect(status.body.items.every((item: { status: string }) => item.status === 'APPROVED')).toBe(true);
  });

  it.each(['batch-approve', 'batch-reject'] as const)('%s는 실제 교착을 롤백하고 새 트랜잭션으로 재시도한 뒤 다음 후보도 처리한다 (T3-23)', async (route) => {
    const items = await seed(2, true);
    const review = await connection.getRepository(PolicyReview).findOneByOrFail({ id: items[0].id });
    const before = await state();
    const blocker = connection.createQueryRunner();
    const first = connection.createQueryRunner();
    const errors: string[] = [];
    const statements: string[] = [];
    const transactions: string[] = [];
    const factory = connection.createQueryRunner.bind(connection);
    let pending: Promise<request.Response> | undefined;
    let create: jest.SpyInstance | undefined;
    try {
      await blocker.connect();
      await blocker.startTransaction();
      // 상대 연결은 후보를 먼저 잠그고, 실제 HTTP 요청은 원래 순서대로 원본부터 잠금
      await blocker.query("SET LOCAL deadlock_timeout = '10s'");
      await blocker.query("SET LOCAL statement_timeout = '8s'");
      const [{ pid }] = await blocker.query('SELECT pg_backend_pid() AS pid');
      await blocker.query(`SELECT id FROM "${schema}".policy_reviews WHERE id = $1 FOR UPDATE`, [review.id]);

      // 실제 DB 교착 감지 시간을 짧게 해 HTTP 트랜잭션이 교착 피해자로 선택되도록 준비
      const query = first.query.bind(first);
      jest.spyOn(first, 'query').mockImplementation(async (...args: Parameters<typeof first.query>) => {
        statements.push(args[0]);
        try { return await query(...args); }
        catch (error) {
          errors.push((error as { driverError?: { code?: string } }).driverError?.code ?? 'UNKNOWN');
          throw error;
        }
      });
      // 모든 시도는 실제 연결과 SQL을 사용하고, 새 트랜잭션 ID로 재시도 여부를 관측
      create = jest.spyOn(connection, 'createQueryRunner').mockImplementation(() => {
        const runner = transactions.length === 0 ? first : factory();
        transactions.push('CONNECTING');
        const index = transactions.length - 1;
        const begin = runner.startTransaction.bind(runner);
        jest.spyOn(runner, 'startTransaction').mockImplementation(async (...args) => {
          await begin(...args);
          if (runner === first) await runner.query("SET LOCAL deadlock_timeout = '50ms'");
          const [{ id }] = await runner.query('SELECT txid_current()::text AS id');
          transactions[index] = id;
        });
        return runner;
      });
      pending = post(route, bodyFor(route, items)).expect(200).then((response) => response);

      // 짐작으로 대기하지 않고 PostgreSQL이 실제 후보 행 잠금 대기를 보고하는지 확인
      let waiting = false;
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        const rows = await admin.query(`SELECT pid FROM pg_stat_activity a
          WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))
            AND wait_event_type = 'Lock'
            AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.relation=$2::regclass)`, [pid, `${schema}.policy_reviews`]);
        waiting = rows.length === 1;
        if (!waiting) await delay(20);
      }
      expect(waiting).toBe(true);
      // 후보 → 원본의 역순 잠금으로 실제 순환 대기를 만들고 DB의 40P01을 관찰
      await blocker.query(`SELECT id FROM "${schema}".source_policies WHERE id = $1 FOR UPDATE`, [review.sourcePolicyId]);
      await blocker.commitTransaction();
      const response = await pending;
      create.mockRestore();
      expect(errors).toEqual(['40P01']);
      expect(statements).toContain('ROLLBACK');
      expect(statements).not.toContain('COMMIT');
      expect(first.isReleased).toBe(true);
      expect(transactions).toHaveLength(3);
      expect(new Set(transactions).size).toBe(3);
      expect(response.body.summary).toEqual({ total: 2, success: 2, conflict: 0, failed: 0, unknown: 0 });
      const after = await state();
      expect(after.sources).toEqual(before.sources);
      expect(after.reviews).toHaveLength(2);
      expect(after.reviews.every((row) => row.status === (route === 'batch-approve' ? 'APPROVED' : 'REJECTED'))).toBe(true);
      if (route === 'batch-reject') expect(after.policies).toEqual(before.policies);
      else expect(after.policies.map((row) => row.id)).toEqual(before.policies.map((row) => row.id));
      if (process.env.STEP32_EVIDENCE_PATH) {
        await writeFile(`${process.env.STEP32_EVIDENCE_PATH}-${route}.json`, JSON.stringify({
          errors, transactions, statements, input: bodyFor(route, items), response: response.body,
          reviews: after.reviews.map(({ id, status, reviewedBy }) => ({ id, status, reviewedBy })),
          publicIdsBefore: before.policies.map((row) => row.id), publicIdsAfter: after.policies.map((row) => row.id),
        }, null, 2));
      }
    } finally {
      // 실패 시에도 상대 잠금을 먼저 풀고 HTTP 처리가 끝난 뒤 연결을 반환
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      if (!blocker.isReleased) await blocker.release();
      try { await pending; } finally {
        create?.mockRestore();
        if (!first.isReleased) await first.release();
      }
    }
  }, 20000);

});
