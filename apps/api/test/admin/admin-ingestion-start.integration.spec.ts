import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { DataSource, QueryRunner } from 'typeorm';
import request from 'supertest';
import { ingestionRunResponseSchema } from '@youth-kkultong/shared';
import { ENVIRONMENT, loadEnvironment } from '../../src/common/environment';
import type { Environment } from '../../src/common/environment';
import * as database from '../../src/database/data-source';
import { createApplication } from '../../src/main';
import { IngestionRun } from '../../src/modules/ingestion/entities/ingestion-run.entity';
import { IngestionRunRepository } from '../../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionConnection } from '../../src/modules/ingestion/connection/ingestion-connection';
import { IngestionLockService } from '../../src/modules/ingestion/connection/ingestion-lock.service';
import { IngestionLogService } from '../../src/modules/ingestion/services/ingestion-log.service';
import { IngestionService } from '../../src/modules/ingestion/services/ingestion.service';
import { IngestionRunsService } from '../../src/modules/ingestion/services/ingestion-runs.service';
import type { YouthCenterRawPolicy } from '../../src/modules/ingestion/sources/youth-center/youth-center-response.schema';
import { testAdminValues } from '../helpers/admin';

const base = '/api/v1/admin/ingestion';

/** 실제 접수 또는 외부 응답을 보류해 HTTP 반환과 저장 경계를 관측 */
function gate() {
  let resume!: () => void;
  const promise = new Promise<void>((resolve) => { resume = resolve; });
  return { promise, resume };
}

/** 실제 HTTP 로그인과 공통 수집, 잠금, 정책 저장 및 별도 DB 조회로 웹 접수 검증 */
describe('웹 수집 비동기 접수 HTTP API', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step29_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(environment.DATABASE_URL);
  url.pathname = `/${name}`;
  let host: DataSource;
  let db: DataSource;
  let api: DataSource;
  let app: INestApplication;
  let created = false;
  let cookie: string;
  let directory: string;
  let requestTime = Date.now();
  let external: ReturnType<typeof gate>;
  let externalStarted: ReturnType<typeof gate>;
  let collected: YouthCenterRawPolicy[];
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let repository: IngestionRunRepository;
  const evidence: Record<string, unknown> = {};
  const originalFetch = globalThis.fetch;

  /** 조건을 충족한 실제 관측값만 반환하고 대기 상한을 넘기면 실패 */
  async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const value = await read();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('실제 상태 확인 대기 상한 초과');
  }

  /** 기존 쿠키 인증과 Origin을 통과하는 접수 POST */
  function post(requestId = randomUUID(), source?: 'youthcenter') {
    return request(app.getHttpServer()).post(`${base}/runs`).set('Cookie', cookie)
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN).send({ requestId, source });
  }

  /** 기본 조회 경로로 원래 요청과 현재 상태 재확인 */
  async function status(requestId: string) {
    return (await request(app.getHttpServer()).get(`${base}/status`).query({ requestId })
      .set('Cookie', cookie).expect(200)).body;
  }

  /** 원본과 후보 및 실행 상태를 실제 SQL로 읽어 증거 저장 */
  async function snapshot() {
    return {
      runs: await db.query('SELECT id, trigger, request_id, requested_by, status, stage, commit_outcome, result, failures FROM ingestion_runs ORDER BY accepted_at'),
      sources: await db.query('SELECT external_id, title FROM source_policies ORDER BY external_id'),
      reviews: await db.query('SELECT status, raw_snapshot->>\'plcyNm\' AS title FROM policy_reviews ORDER BY id'),
      publicCount: (await db.query('SELECT count(*)::int AS count FROM policies'))[0].count,
    };
  }

  /** 종료 기록과 최종 파일 로그까지 확인해 다음 테스트와 작업이 겹치는 상황 방지 */
  async function finished(requestId: string) {
    const state = await until(() => status(requestId), (value) =>
      ['SUCCESS', 'FAILED', 'INTERRUPTED'].includes(value.requestedRun?.status));
    await until(async () => {
      try { return (await readFile(join(directory, 'policies-import.jsonl'), 'utf8')).split('\n')
        .filter(Boolean).map((line) => JSON.parse(line)); }
      catch { return []; }
    }, (logs) => logs.some((entry) => entry.runId === state.requestedRun.id && entry.event === 'RUN_FINISHED'));
    return state.requestedRun;
  }

  beforeAll(async () => {
    host = database.createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    db = database.createDataSource({ ...environment, DATABASE_URL: url.href });
    await db.initialize();
    await db.runMigrations();
    api = database.createDataSource({ ...environment, DATABASE_URL: url.href });
    const factory = jest.spyOn(database, 'createDataSource').mockReturnValue(api);
    const originalNow = Date.now;
    // 호출 제한의 실제 분 단위를 유지하면서 테스트 사이의 시각만 전진
    Date.now = () => requestTime;
    try { app = await createApplication({ ...testAdminValues, POLICY_SCHEDULE_ENABLED: 'false' }); }
    finally { factory.mockRestore(); Date.now = originalNow; }
    await app.listen(0, '127.0.0.1');
    app.get<Environment>(ENVIRONMENT).YOUTH_CENTER_REQUEST_DELAY_MS = 0;
    directory = await mkdtemp(join(tmpdir(), 'mvp3-step29-'));
    Object.assign(app.get(IngestionLogService), { directory });
    repository = app.get(IngestionRunRepository);
  });

  beforeEach(async () => {
    await db.query('TRUNCATE ingestion_runs, policy_reviews, source_policies, policies CASCADE');
    requestTime += 60001;
    jest.spyOn(Date, 'now').mockImplementation(() => requestTime);
    cookie = (await request(app.getHttpServer()).post('/api/v1/admin/auth/login')
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN)
      .send({ username: testAdminValues.ADMIN_USERNAME, password: 'test-only-password' }).expect(200))
      .headers['set-cookie'][0].split(';')[0];
    external = gate();
    externalStarted = gate();
    collected = [{ plcyNo: 'web-step29-policy', plcyNm: '웹 접수 검증 정책', inqCnt: '7' }];
    fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new URL(String(input)).hostname !== 'www.youthcenter.go.kr') return originalFetch(input, init);
      externalStarted.resume();
      await external.promise;
      const pageSize = Number(new URL(String(input)).searchParams.get('pageSize'));
      return Response.json({ resultCode: 200, resultMessage: '성공', result: {
        pagging: { totCount: collected.length, pageNum: 1, pageSize },
        youthPolicyList: collected,
      } });
    });
  });

  afterEach(() => { external?.resume(); jest.restoreAllMocks(); });
  afterAll(async () => {
    try {
      if (process.env.STEP29_EVIDENCE_PATH) await writeFile(process.env.STEP29_EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
      if (app) await app.close();
    } finally {
      if (db?.isInitialized) await db.destroy();
      if (created) await host.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      if (host?.isInitialized) await host.destroy();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['없음', '변조', '중복', '만료'] as const)('%s 인증은 수집 실행 전에 401', async (mode) => {
    const start = jest.spyOn(app.get(IngestionService), 'startWebRun');
    if (mode === '만료') requestTime += 28800000;
    let pending = request(app.getHttpServer()).post(`${base}/runs`).set('Origin', testAdminValues.ADMIN_WEB_ORIGIN);
    if (mode !== '없음') pending = pending.set('Cookie', mode === '중복' ? `${cookie}; ${cookie}` : mode === '변조' ? `${cookie}broken` : cookie);
    await pending.send({ requestId: randomUUID() }).expect(401);
    expect(start).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['없음', '다른 출처'])('%s Origin은 403, 수집 실행 없음', async (mode) => {
    let pending = request(app.getHttpServer()).post(`${base}/runs`).set('Cookie', cookie);
    if (mode === '다른 출처') pending = pending.set('Origin', 'https://invalid.example');
    await pending.send({ requestId: randomUUID() }).expect(403);
    expect(await db.getRepository(IngestionRun).count()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { requestId: 'bad' }, { requestId: null }, { requestId: [randomUUID()] },
    { requestId: randomUUID(), requestedBy: 'forged-admin' },
    { requestId: randomUUID(), source: 'unknown' }])('잘못된 입력 %j는 400', async (body) => {
    await request(app.getHttpServer()).post(`${base}/runs`).set('Cookie', cookie)
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN).send(body).expect(400);
    expect(await db.getRepository(IngestionRun).count()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('JSON 이외 본문과 본문 한도 초과는 415와 413', async () => {
    await request(app.getHttpServer()).post(`${base}/runs`).set('Cookie', cookie)
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN).type('text').send('requestId=bad').expect(415);
    await request(app.getHttpServer()).post(`${base}/runs`).set('Cookie', cookie)
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN).send({ requestId: 'x'.repeat(17000) }).expect(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('수집 완료 전 202와 처리자를 반환하고 동일 ID의 진행 중·종료 후 요청은 200', async () => {
    const requestId = randomUUID();
    evidence.before = await snapshot();
    const response = await post(requestId).expect(202);
    evidence.input = { requestId };
    evidence.accepted = response.body;
    expect(response.headers['cache-control']).toBe('no-store');
    const { run } = ingestionRunResponseSchema.parse(response.body);
    expect(run).toMatchObject({ trigger: 'WEB', requestId, requestedBy: testAdminValues.ADMIN_USERNAME, status: 'ACCEPTED' });
    expect(JSON.stringify(response.body)).not.toMatch(/ownerPid|backendStart/);
    await externalStarted.promise;
    expect((await status(requestId)).requestedRun.id).toBe(run.id);
    const repeated = await post(requestId, 'youthcenter').expect(200);
    expect(repeated.body.run.id).toBe(run.id);
    evidence.repeated = { status: repeated.status, id: repeated.body.run.id };
    evidence.during = await snapshot();
    expect(evidence.during).toMatchObject({ sources: [], reviews: [], publicCount: 0 });
    const conflict = await post().expect(409);
    evidence.conflict = conflict.body;
    expect(conflict.body).toMatchObject({ code: 'INGESTION_ALREADY_RUNNING', currentRunId: run.id });
    external.resume();
    expect(await finished(requestId)).toMatchObject({ id: run.id, status: 'SUCCESS', commitOutcome: 'COMMITTED',
      result: { counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 }, reviewCreatedCount: 1 } });
    expect((await post(requestId).expect(200)).body.run).toMatchObject({ id: run.id, status: 'SUCCESS' });
    // 최초 조회와 잠금 획득 사이에 같은 요청이 완료된 경쟁에서도 기존 실행 반환
    jest.spyOn(app.get(IngestionRunsService), 'findByRequestId').mockResolvedValueOnce(null);
    expect((await post(requestId).expect(200)).body.run.id).toBe(run.id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    evidence.after = await snapshot();
    expect((evidence.after as { runs: unknown[] }).runs).toHaveLength(1);
  });

  it('다른 출처의 동일 요청 ID를 건드리지 않고 과거 실행 집계를 공통 형식으로 반환한다', async () => {
    const requestId = randomUUID();
    const result = { counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
      reviewCreatedCount: 1, reviewSupersededCount: 0 };
    const legacyResult = { ...result, publicViewUpdatedCount: 7 };
    const [{ id: legacyId }] = await db.query(`
      INSERT INTO ingestion_runs (source, trigger, request_id, requested_by, owner_pid, owner_backend_start,
        status, stage, commit_outcome, result, started_at, collected_at, finished_at)
      VALUES ('gov24', 'WEB', $1, 'test-admin', pg_backend_pid(), now(), 'SUCCESS', 'COMPLETE',
        'COMMITTED', $2, now(), now(), now()) RETURNING id
    `, [requestId, JSON.stringify(legacyResult)]);
    const detail = await request(app.getHttpServer()).get(`${base}/runs/${legacyId}`)
      .set('Cookie', cookie).expect(200);
    expect(ingestionRunResponseSchema.parse(detail.body).run).toMatchObject({ id: legacyId, source: 'gov24' });
    expect(detail.body.run.result).toEqual(result);
    expect(await db.query('SELECT result FROM ingestion_runs WHERE id = $1', [legacyId])).toEqual([{ result: legacyResult }]);
    expect(await status(requestId)).toMatchObject({ source: 'youthcenter', requestedRun: null, lastSuccessfulRun: null });
    external.resume();
    const response = await post(requestId).expect(202);
    const run = await finished(requestId);
    expect(run.id).toBe(response.body.run.id);
    expect(run.id).not.toBe(legacyId);
    expect(await db.query('SELECT result FROM ingestion_runs WHERE id = $1', [run.id])).toEqual([{ result }]);
    const list = await request(app.getHttpServer()).get(`${base}/runs`).query({ source: 'youthcenter' })
      .set('Cookie', cookie).expect(200);
    expect(list.body.items.map(({ id }: { id: string }) => id)).toEqual([run.id]);
    evidence.compatibility = { legacyId, stored: legacyResult, response: detail.body.run.result, currentId: run.id };
  });

  it('두 번 누락된 승인 정책이 조회수만 달라져 복귀하면 누락을 초기화하고 승인 행과 후보를 보존한다', async () => {
    const raw = { plcyNo: 'step2-return', plcyNm: '청년 Ａ (2)', lclsfNm: '주거, 교육･직업훈련', inqCnt: '7' };
    async function collect(values: YouthCenterRawPolicy[]) {
      collected = values;
      const requestId = randomUUID();
      await post(requestId, 'youthcenter').expect(202);
      const run = await finished(requestId);
      expect(run).toMatchObject({ source: 'youthcenter', status: 'SUCCESS', commitOutcome: 'COMMITTED' });
      return run;
    }
    async function sources() {
      return db.query(`SELECT id, normalized_title, categories, content_hash, missing_count,
          last_collection_result, raw_json->>'inqCnt' AS views
        FROM source_policies WHERE external_id = $1`, [raw.plcyNo]);
    }

    external.resume();
    const first = await collect([raw]);
    const [review] = await db.query('SELECT id, categories, content_hash, base_content_hash FROM policy_reviews');
    const response = await request(app.getHttpServer()).post(`/api/v1/admin/reviews/${review.id}/approve`)
      .set('Cookie', cookie).set('Origin', testAdminValues.ADMIN_WEB_ORIGIN)
      .send({ confirmYouthRelevance: true, contentHash: review.content_hash, baseContentHash: review.base_content_hash }).expect(200);
    const readPublic = () => db.query("SELECT to_jsonb(p) AS data FROM policies p WHERE p.id = $1", [response.body.policyId]);
    const publicBefore = await readPublic();
    const before = await sources();
    expect(before[0]).toMatchObject({ normalized_title: '청년a2', categories: ['HOUSING', 'EDUCATION'],
      content_hash: review.content_hash, missing_count: 0, views: '7' });
    expect(review.categories).toEqual(before[0].categories);
    const observations = [{ id: first.id, result: first.result, source: before[0] }];
    for (const missingCount of [1, 2]) {
      const run = await collect([]);
      const [source] = await sources();
      expect(run.result.counts.MISSING).toBe(1);
      expect(source).toEqual({ ...before[0], missing_count: missingCount, last_collection_result: 'MISSING' });
      observations.push({ id: run.id, result: run.result, source });
    }
    const returned = await collect([{ ...raw, inqCnt: '99' }]);
    const [source] = await sources();
    expect(returned.result).toEqual({ counts: { NEW: 0, CHANGED: 0, UNCHANGED: 1, MISSING: 0 },
      reviewCreatedCount: 0, reviewSupersededCount: 0 });
    expect(source).toEqual({ ...before[0], views: '99', last_collection_result: 'UNCHANGED' });
    expect(await readPublic()).toEqual(publicBefore);
    expect(await db.query('SELECT id, status FROM policy_reviews')).toEqual([{ id: review.id, status: 'APPROVED' }]);
    observations.push({ id: returned.id, result: returned.result, source });
    evidence.returned = { publicId: response.body.policyId, reviewId: review.id, observations };
  });

  it('동일 요청의 접수 COMMIT 전에는 일시적 409/NULL, 확정 후 상태에서 같은 실행 확인', async () => {
    const beforeCommit = gate();
    const resume = gate();
    const create = repository.createAccepted.bind(repository);
    const write = jest.spyOn(repository, 'createAccepted').mockImplementationOnce(async (manager, input) => {
      await manager.queryRunner!.startTransaction();
      const run = await create(manager, input);
      beforeCommit.resume();
      await resume.promise;
      await manager.queryRunner!.commitTransaction();
      return run;
    });
    const requestId = randomUUID();
    let returned = false;
    const first = post(requestId).then((response) => { returned = true; return response; });
    try {
      await beforeCommit.promise;
      const conflict = await post(requestId).expect(409);
      evidence.beforeCommitConflict = conflict.body;
      expect(conflict.body).toMatchObject({ code: 'INGESTION_ALREADY_RUNNING', currentRunId: null });
      expect((await status(requestId)).requestedRun).toBeNull();
      expect(returned).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { resume.resume(); }
    const response = await first;
    expect(response.status).toBe(202);
    write.mockRestore();
    expect((await status(requestId)).requestedRun.id).toBe(response.body.run.id);
    expect((await post(requestId).expect(200)).body.run.id).toBe(response.body.run.id);
    external.resume();
    await finished(requestId);
    expect(await db.getRepository(IngestionRun).count()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('서로 다른 HTTP 요청의 동일 ID 동시 접수에서도 실행과 수집은 한 번', async () => {
    const requestId = randomUUID();
    const responses = await Promise.all([post(requestId), post(requestId), post(requestId)]);
    expect(responses.filter((response) => response.status === 202)).toHaveLength(1);
    expect(responses.every((response) => [200, 202, 409].includes(response.status))).toBe(true);
    const runId = responses.find((response) => response.status === 202)!.body.run.id;
    expect((await status(requestId)).requestedRun.id).toBe(runId);
    external.resume();
    await finished(requestId);
    expect(await db.getRepository(IngestionRun).count()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('접수 기록 실패는 503이며 외부 호출·접수 행·잠금이 남지 않음', async () => {
    jest.spyOn(repository, 'createAccepted').mockRejectedValueOnce(new Error('비밀 원문 오류'));
    const response = await post().expect(503);
    evidence.acceptanceFailure = response.body;
    expect(JSON.stringify(response.body)).not.toContain('비밀');
    expect(await db.getRepository(IngestionRun).count()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    await new IngestionLockService(db).runWithLock(async () => undefined).then((value) => expect(value.status).toBe('COMPLETED'));
  });

  it('접수 INSERT 응답 유실은 새 연결로 확인하고 원래 연결의 수집을 중단', async () => {
    const create = repository.createAccepted.bind(repository);
    jest.spyOn(repository, 'createAccepted').mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error('COMMIT 응답 유실');
    });
    const requestId = randomUUID();
    const response = await post(requestId).expect(202);
    const run = await finished(requestId);
    expect(run).toMatchObject({ id: response.body.run.id, status: 'FAILED', commitOutcome: 'NOT_COMMITTED',
      failures: [{ stage: 'RUN_STATE', reason: 'RECORD_WRITE_FAILED' }] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await post(requestId).expect(200)).body.run.id).toBe(run.id);
    evidence.lostInsertResponse = run;
  });

  it('접수 SQL 무응답은 제한 후 연결 폐기, 늦은 응답에도 외부 수집을 시작하지 않음', async () => {
    const createRunner = api.createQueryRunner.bind(api);
    const releaseResponse = gate();
    const factory = jest.spyOn(api, 'createQueryRunner').mockImplementation((...args) => {
      const runner = createRunner(...args);
      const query = runner.query.bind(runner);
      runner.query = async (...parameters: Parameters<QueryRunner['query']>) => {
        const value = await query(...parameters);
        if (/^INSERT INTO "ingestion_runs"/.test(parameters[0])) await releaseResponse.promise;
        return value;
      };
      return runner;
    });
    const lock = app.get(IngestionLockService);
    const connect = jest.spyOn(lock, 'createConnection').mockImplementation(() => new IngestionConnection(api.createQueryRunner(), { queryTimeoutMs: 200 }));
    const requestId = randomUUID();
    try {
      const response = await post(requestId).expect(202);
      expect(await finished(requestId)).toMatchObject({ id: response.body.run.id, status: 'FAILED', commitOutcome: 'NOT_COMMITTED',
        failures: [{ stage: 'RUN_STATE', reason: 'OPERATION_TIMEOUT' }] });
      releaseResponse.resume();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await db.getRepository(IngestionRun).count()).toBe(1);
    } finally { releaseResponse.resume(); connect.mockRestore(); factory.mockRestore(); }
  });

  it('접수 전 실제 SQL 지연은 503이며 연결 종료 뒤에도 늦은 INSERT 없음', async () => {
    const lock = app.get(IngestionLockService);
    const connect = jest.spyOn(lock, 'createConnection').mockImplementation(() => new IngestionConnection(api.createQueryRunner(), { queryTimeoutMs: 200 }));
    const create = repository.createAccepted.bind(repository);
    jest.spyOn(repository, 'createAccepted').mockImplementationOnce(async (manager, input) => {
      await manager.query('SELECT pg_sleep(0.5)');
      return create(manager, input);
    });
    try {
      await post().expect(503);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(await db.getRepository(IngestionRun).count()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await new IngestionLockService(db).runWithLock(async () => undefined)).status).toBe('COMPLETED');
    } finally { connect.mockRestore(); }
  });

  it('접수 HTTP 연결을 COMMIT 전에 닫아 응답을 잃어도 동일 요청 조회와 수집 완료 유지', async () => {
    const beforeCommit = gate();
    const resume = gate();
    const create = repository.createAccepted.bind(repository);
    jest.spyOn(repository, 'createAccepted').mockImplementationOnce(async (manager, input) => {
      await manager.queryRunner!.startTransaction();
      const run = await create(manager, input);
      beforeCommit.resume();
      await resume.promise;
      await manager.queryRunner!.commitTransaction();
      return run;
    });
    const requestId = randomUUID();
    const client = httpRequest(`${await app.getUrl()}${base}/runs`, { method: 'POST', headers: {
      Cookie: cookie, Origin: testAdminValues.ADMIN_WEB_ORIGIN, 'Content-Type': 'application/json',
    } });
    client.on('error', () => { /* 응답 전 클라이언트 종료를 의도적으로 주입 */ });
    const closed = new Promise<void>((resolve) => client.once('close', resolve));
    client.end(JSON.stringify({ requestId }));
    try {
      await beforeCommit.promise;
      client.destroy();
      await closed;
    } finally { resume.resume(); }
    await externalStarted.promise;
    const state = await status(requestId);
    expect(state.requestedRun).toMatchObject({ requestId, status: 'RUNNING' });
    expect((await post(requestId).expect(200)).body.run.id).toBe(state.requestedRun.id);
    external.resume();
    const run = await finished(requestId);
    expect(run).toMatchObject({ id: state.requestedRun.id, status: 'SUCCESS', commitOutcome: 'COMMITTED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.getRepository(IngestionRun).count()).toBe(1);
    evidence.disconnectedRequest = run;
  });

  it('202 이후 외부 호출 실패는 처리되지 않은 예외 없이 실행 기록의 FAILED로 수렴', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({}, { status: 403 }));
    const requestId = randomUUID();
    const response = await post(requestId).expect(202);
    expect(await finished(requestId)).toMatchObject({ id: response.body.run.id, status: 'FAILED', commitOutcome: 'NOT_COMMITTED',
      failures: [{ stage: 'API', reason: 'NON_RETRYABLE_HTTP', httpStatus: 403 }] });
  });
});
