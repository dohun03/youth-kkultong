import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import type { DataSource, QueryRunner } from 'typeorm';
import request from 'supertest';
import { ingestionRunListResponseSchema, ingestionRunResponseSchema, ingestionStatusResponseSchema } from '@youth-kkultong/shared';
import { loadEnvironment } from '../../src/common/environment';
import * as database from '../../src/database/data-source';
import { createApplication } from '../../src/main';
import { IngestionRun } from '../../src/modules/ingestion/entities/ingestion-run.entity';
import { IngestionRunRepository } from '../../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionLockService } from '../../src/modules/ingestion/connection/ingestion-lock.service';
import { IngestionRunsService } from '../../src/modules/ingestion/services/ingestion-runs.service';
import { testAdminValues } from '../helpers/admin';

const base = '/api/v1/admin/ingestion';
const result = { counts: { NEW: 0, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
  reviewCreatedCount: 0, reviewSupersededCount: 0 };

/** 실제 로그인, HTTP 앱, 격리 DB와 독립 CLI로 수집 조회 계약 검증 */
describe('관리자 수집 상태와 실행 기록 HTTP API', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step25_${randomUUID().replaceAll('-', '')}`;
  const schema = `step27_cli_${randomUUID().replaceAll('-', '')}`;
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
  const repository = new IngestionRunRepository();

  /** 운영과 같은 앱 생성 진입점에서 HTTP 전용 실행 기록 정리까지 실행 */
  async function startHttp(): Promise<void> {
    api = database.createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({ schema,
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
    const factory = jest.spyOn(database, 'createDataSource').mockReturnValue(api);
    const originalNow = Date.now;
    Date.now = () => requestTime;
    try { app = await createApplication({ ...testAdminValues, POLICY_SCHEDULE_ENABLED: 'false' }); }
    finally { factory.mockRestore(); Date.now = originalNow; }
    await app.listen(0, '127.0.0.1');
  }

  /** 실제 로그인으로 발급받은 쿠키 사용 */
  async function login(): Promise<void> {
    const response = await request(app.getHttpServer()).post('/api/v1/admin/auth/login')
      .set('Origin', testAdminValues.ADMIN_WEB_ORIGIN)
      .send({ username: testAdminValues.ADMIN_USERNAME, password: 'test-only-password' }).expect(200);
    cookie = (response.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  }

  beforeAll(async () => {
    host = database.createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    db = database.createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({ schema,
      extra: { options: `-c timezone=Asia/Seoul -c search_path=${schema}` } });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.runMigrations();
    directory = await mkdtemp(join(tmpdir(), 'mvp3-step25-'));
    await startHttp();
  });
  beforeEach(async () => {
    await db.getRepository(IngestionRun).deleteAll();
    requestTime += 60001;
    jest.spyOn(Date, 'now').mockImplementation(() => requestTime);
    await login();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (app) await app.close(); }
    finally {
      try { if (db?.isInitialized) await db.destroy(); }
      finally {
        try { if (created) await host.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
        finally {
          if (host?.isInitialized) await host.destroy();
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      }
    }
  });

  /** 인증을 거치는 실제 HTTP 조회 */
  function get(path: string, auth: string | null = cookie) {
    const pending = request(app.getHttpServer()).get(`${base}/${path}`);
    return auth === null ? pending : pending.set('Cookie', auth);
  }

  /** 페이지와 마지막 정상 실행 판정을 위한 DB 제약을 만족하는 실행 기록 준비 */
  async function seed(trigger: 'CLI' | 'CRON' | 'WEB' = 'CLI', status: 'SUCCESS' | 'FAILED' | 'INTERRUPTED' = 'SUCCESS', committed = status === 'SUCCESS') {
    const lock = new IngestionLockService(db);
    const connection = lock.createConnection();
    const { runner } = connection;
    try {
      await connection.connect();
      expect(await connection.tryLock()).toBe(true);
      const owner = await lock.getOwner(runner);
      const requestId = trigger === 'WEB' ? randomUUID() : null;
      const run = await repository.createAccepted(runner.manager, { trigger, requestId,
        requestedBy: requestId ? testAdminValues.ADMIN_USERNAME : null, owner });
      await repository.markRunning(runner.manager, run.id, owner);
      if (committed) {
        await repository.markCommitUnknown(runner.manager, run.id, owner);
        await runner.startTransaction();
        const [{ now }] = await runner.query('SELECT clock_timestamp() AS now');
        await repository.saveCommittedResult(runner.manager, run.id, owner, result, now);
        await runner.commitTransaction();
      }
      if (status === 'SUCCESS') await repository.markSuccess(runner.manager, run.id, owner);
      else if (status === 'FAILED') await repository.markFailed(runner.manager, run.id, owner, 'LOCK_RELEASE', [{ stage: 'LOCK_RELEASE', reason: 'RELEASE_FAILED' }]);
      else await repository.markInterrupted(runner.manager, run.id, owner, [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }]);
      return { id: run.id, requestId };
    } finally { await connection.close([]); }
  }

  for (const path of ['status', 'runs', `runs/${randomUUID()}`]) {
    it.each(['없음', '변조', '중복', '만료'] as const)(`${path}: %s 인증은 조회 전에 401로 거부`, async (mode) => {
      const service = app.get(IngestionRunsService);
      const reads = [jest.spyOn(service, 'findStatus'), jest.spyOn(service, 'findList'), jest.spyOn(service, 'findById')];
      let auth: string | null = null;
      if (mode === '변조') auth = `${cookie}broken`;
      if (mode === '중복') auth = `${cookie}; ${cookie}`;
      if (mode === '만료') requestTime += 28800000;
      if (mode === '만료') auth = cookie;
      const response = await get(path, auth).expect(401);
      expect(response.body.code).toBe('ADMIN_UNAUTHORIZED');
      expect(response.headers['cache-control']).toBe('no-store');
      for (const read of reads) expect(read).not.toHaveBeenCalled();
    });
  }

  it.each([
    'runs?page=0', 'runs?page=-1', 'runs?page=1.1', 'runs?page=1e2', 'runs?page=9007199254740992',
    'runs?page=9007199254740991&limit=100', 'runs?page=1&page=2', 'runs?page[]=1',
    'runs?limit=10', 'runs?limit=20&limit=50', 'runs?unknown=1',
    'status?requestId=bad', `status?requestId=${randomUUID()}&requestId=${randomUUID()}`,
    'status?requestId[]=1', 'status?unknown=1', 'runs/not-a-uuid',
  ])('%s: 잘못된 query와 경로는 DB 조회 전에 400', async (path) => {
    const service = app.get(IngestionRunsService);
    const reads = [jest.spyOn(service, 'findStatus'), jest.spyOn(service, 'findList'), jest.spyOn(service, 'findById')];
    await get(path).expect(400);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it('기록이 없으면 정상 대기와 빈 페이지를 반환하고 없는 실행은 전용 404', async () => {
    const status = await get('status').expect(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(ingestionStatusResponseSchema.parse(status.body)).toMatchObject({
      isRunning: false, activityWarning: null, currentRun: null, lastRun: null, lastSuccessfulRun: null, requestedRun: null,
    });
    expect((await get('runs').expect(200)).body).toEqual({ items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } });
    expect((await get(`runs/${randomUUID()}`).expect(404)).body).toEqual({
      code: 'INGESTION_RUN_NOT_FOUND', message: '수집 실행 기록을 찾을 수 없습니다.',
    });
  });

  it('WEB, CLI, CRON과 모든 종료 상태를 동일 시각에는 ID 오름차순으로 조회', async () => {
    for (let index = 0; index < 23; index++) await seed((['WEB', 'CLI', 'CRON'] as const)[index % 3],
      (['SUCCESS', 'FAILED', 'INTERRUPTED'] as const)[index % 3]);
    await db.query('UPDATE ingestion_runs SET accepted_at = $1', ['2026-01-01T00:00:00Z']);
    const expected = await db.getRepository(IngestionRun).find({ order: { acceptedAt: 'DESC', id: 'ASC' } });
    const first = ingestionRunListResponseSchema.parse((await get('runs').expect(200)).body);
    expect(first.pagination).toEqual({ page: 1, limit: 20, total: 23, totalPages: 2 });
    expect(first.items.map(({ id }) => id)).toEqual(expected.slice(0, 20).map(({ id }) => id));
    const second = (await get('runs?page=2').expect(200)).body;
    expect(second.items.map((item: { id: string }) => item.id)).toEqual(expected.slice(20).map(({ id }) => id));
    for (const limit of [50, 100]) {
      const response = ingestionRunListResponseSchema.parse((await get(`runs?limit=${limit}`).expect(200)).body);
      expect(response.items).toHaveLength(23);
      expect(response.pagination).toEqual({ page: 1, limit, total: 23, totalPages: 1 });
    }
    expect((await get('runs?page=3').expect(200)).body).toEqual({ items: [], pagination: { page: 3, limit: 20, total: 23, totalPages: 2 } });
    const detail = ingestionRunResponseSchema.parse((await get(`runs/${first.items[0].id}`).expect(200)).body);
    expect(detail.run).toEqual(first.items[0]);
    expect(JSON.stringify(detail)).not.toMatch(/ownerPid|ownerBackendStart|owner_pid|backend_start/);
  });

  it('목록의 건수 조회 직후 다른 연결이 기록을 추가해도 한 시점의 페이지를 반환', async () => {
    const original = await seed();
    const create = api.createQueryRunner.bind(api);
    let inserted = false;
    const factory = jest.spyOn(api, 'createQueryRunner').mockImplementation((...args) => {
      const runner = create(...args);
      const query = runner.query.bind(runner);
      runner.query = async (...parameters: Parameters<QueryRunner['query']>) => {
        const value = await query(...parameters);
        if (!inserted && parameters[0].includes('COUNT(')) { inserted = true; await seed('CRON'); }
        return value;
      };
      return runner;
    });
    const response = await get('runs').expect(200);
    factory.mockRestore();
    expect(inserted).toBe(true);
    expect(response.body.pagination.total).toBe(1);
    expect(response.body.items.map((item: { id: string }) => item.id)).toEqual([original.id]);
    expect((await get('runs').expect(200)).body.pagination.total).toBe(2);
  });

  it('마지막 정상 실행은 종료 시각으로 고르고 반영 후 정리 실패는 최신 실행으로만 표시', async () => {
    const first = await seed('CLI');
    const later = await seed('CRON');
    // 먼저 접수된 실행이 더 늦게 끝난 경우를 재현
    await db.query("UPDATE ingestion_runs SET finished_at = clock_timestamp() + interval '1 second' WHERE id = $1", [first.id]);
    const failed = await seed('WEB', 'FAILED', true);
    const response = ingestionStatusResponseSchema.parse((await get(`status?requestId=${failed.requestId}`).expect(200)).body);
    expect(response.lastSuccessfulRun?.id).toBe(first.id);
    expect(response.lastSuccessfulRun?.id).not.toBe(later.id);
    expect(response.lastRun).toMatchObject({ id: failed.id, status: 'FAILED', commitOutcome: 'COMMITTED', result });
    expect(response.requestedRun).toEqual(response.lastRun);
    expect((await get(`status?requestId=${randomUUID()}`).expect(200)).body.requestedRun).toBeNull();
    expect((await get('status').expect(200)).body.requestedRun).toBeNull();
  });

  it('실제 잠금만 있고 실행 행이 없으면 실행 정보 확인 중으로 응답', async () => {
    await new IngestionLockService(db).runWithLock(async () => {
      const response = await get('status').expect(200);
      expect(response.body).toMatchObject({ isRunning: true, activityWarning: 'LOCK_WITHOUT_RUN', currentRun: null });
    });
  });

  it('잠금 검사만 실패하면 기록을 보존하고 정상 대기 대신 확인 불가로 응답', async () => {
    const known = await seed();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await new IngestionLockService(db).runWithLock(async () => {
      jest.spyOn(app.get(IngestionLockService), 'findOwner').mockRejectedValueOnce(new Error('password=private'));
      const response = await get('status').expect(200);
      expect(response.body).toMatchObject({ isRunning: null, activityWarning: 'STATE_UNVERIFIED',
        currentRun: null, lastRun: { id: known.id }, lastSuccessfulRun: { id: known.id } });
      expect(JSON.stringify(response.body)).not.toContain('private');
    });
  });

  it('HTTP 부팅이 남은 접수를 INTERRUPTED로 정리하고 다른 정상 기록은 보존', async () => {
    const successful = await seed();
    const lock = new IngestionLockService(db);
    let id!: string;
    await lock.runWithLock(async (runner) => {
      const owner = await lock.getOwner(runner);
      id = (await repository.createAccepted(runner.manager, { trigger: 'CLI', requestId: null, requestedBy: null, owner })).id;
    });
    await app.close();
    await startHttp();
    expect(await db.getRepository(IngestionRun).findOneBy({ id })).toMatchObject({ status: 'INTERRUPTED',
      commitOutcome: 'NOT_COMMITTED', finishedAt: null, failures: [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }] });
    await login();
    expect((await get('status').expect(200)).body).toMatchObject({ isRunning: false, lastRun: { id }, lastSuccessfulRun: { id: successful.id } });
  });

  it('독립 CLI의 실행 중, 종료와 파일 경고를 세 GET API 및 실제 DB로 확인', async () => {
    const logDirectory = join(directory, randomUUID());
    // 진단 로그 경로가 막혀도 정상 실행은 마지막 정상 수집에 포함
    await writeFile(logDirectory, '파일 로그 차단');
    const child = spawn(process.execPath, ['--require', join(__dirname, '../fixtures/ingestion-cli.preload.cjs'), join(__dirname, '../../src/cli/import-policies.ts')], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, NODE_OPTIONS: '', DATABASE_URL: url.href, YOUTH_CENTER_API_KEY: 'step25-test-key',
        YOUTH_CENTER_PAGE_SIZE: '2', YOUTH_CENTER_REQUEST_DELAY_MS: '0',
        INGESTION_TEST_SCHEMA: schema, INGESTION_TEST_LOG_DIRECTORY: logDirectory, INGESTION_TEST_MODE: 'API_PAUSE' },
    });
    let output = '';
    child.stdout!.on('data', (chunk) => { output += String(chunk); });
    child.stderr!.on('data', (chunk) => { output += String(chunk); });
    const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { cleanup(); reject(new Error('CLI 응답 시간 초과')); }, 10000);
        const message = (value: { event?: string }) => { if (value.event === 'API_PAUSED') { cleanup(); resolve(); } };
        const exit = () => { cleanup(); reject(new Error('CLI 조기 종료')); };
        const cleanup = () => { clearTimeout(timeout); child.off('message', message); child.off('exit', exit); };
        child.on('message', message); child.once('exit', exit);
      });
      // 별도 CLI가 계속 잠금을 가진 채 HTTP 앱만 재시작해도 실행 중 상태를 보존
      await app.close();
      await startHttp();
      await login();
      const running = ingestionStatusResponseSchema.parse((await get('status').expect(200)).body);
      expect(running).toMatchObject({ isRunning: true, currentRun: { trigger: 'CLI', status: 'RUNNING' } });
      const id = running.currentRun!.id;
      expect((await get(`runs/${id}`).expect(200)).body.run).toEqual(running.currentRun);
      expect((await get('runs').expect(200)).body.items[0]).toEqual(running.currentRun);
      child.send('RESUME');
      expect(await closed).toBe(0);
      expect(output).toContain('FILE_LOG_FAILED');
      const finished = ingestionStatusResponseSchema.parse((await get('status').expect(200)).body);
      expect(finished).toMatchObject({ isRunning: false, lastRun: { id, status: 'SUCCESS', commitOutcome: 'COMMITTED' }, lastSuccessfulRun: { id } });
      const rows = await db.query('SELECT id, trigger, status, commit_outcome, result, failures FROM ingestion_runs WHERE id = $1', [id]);
      expect(rows[0].result).toEqual(finished.lastRun!.result);
      // 실제 실행한 증거만 리포트에 옮길 수 있도록 선택적으로 임시 파일에 보관
      if (process.env.STEP25_EVIDENCE_PATH) await writeFile(process.env.STEP25_EVIDENCE_PATH, JSON.stringify({ rows, running, finished }, null, 2));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  }, 30000);

  it('예상하지 못한 내부 오류는 원문 없이 500으로 응답', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(app.get(IngestionRunsService), 'findById').mockRejectedValueOnce(new Error('password=private'));
    const response = await get(`runs/${randomUUID()}`).expect(500);
    expect(response.body).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: '서버 내부 오류가 발생했습니다.' });
  });

  it('DB 전체 조회 불가 시 세 경로 모두 안전한 503과 no-store로 응답', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await api.destroy();
    try {
      for (const path of ['status', 'runs', `runs/${randomUUID()}`]) {
        const response = await get(path).expect(503);
        expect(response.body.code).toBe('SERVICE_UNAVAILABLE');
        expect(response.headers['cache-control']).toBe('no-store');
        expect(JSON.stringify(response.body)).not.toContain('postgres');
      }
    } finally { await api.initialize(); }
  });
});
