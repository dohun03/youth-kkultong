import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { loadEnvironment } from '../src/common/environment';
import { createDataSource } from '../src/database/data-source';
import { CreateIngestionRuns1795114800000 } from '../src/database/migrations/1795114800000-create-ingestion-runs';
import { IngestionRun } from '../src/modules/ingestion/entities/ingestion-run.entity';
import {
  IngestionRunRepository, IngestionRunStateConflictError,
} from '../src/modules/ingestion/repositories/ingestion-run.repository';

/** 실제 제약과 조건부 UPDATE를 격리 PostgreSQL에서 확인 */
describe('수집 실행 저장소', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step19_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(environment.DATABASE_URL);
  url.pathname = `/${name}`;
  const repository = new IngestionRunRepository();
  let host: DataSource;
  let database: DataSource;
  let created = false;

  beforeAll(async () => {
    host = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    database = createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({
      entities: [IngestionRun], migrations: [CreateIngestionRuns1795114800000],
    });
    await database.initialize();
    await database.runMigrations();
  });

  afterAll(async () => {
    try { if (database?.isInitialized) await database.destroy(); }
    finally {
      try { if (created && host?.isInitialized) await host.query(`DROP DATABASE "${name}"`); }
      finally { if (host?.isInitialized) await host.destroy(); }
    }
  });

  beforeEach(async () => database.query('TRUNCATE TABLE ingestion_runs'));

  /** DB에서 잠금 연결과 같은 PID 및 시작 시각을 읽어 입력 */
  async function owner(): Promise<{ pid: number; backendStart: string }> {
    const [row]: { pid: number; backend_start: string }[] = await database.query(`
      SELECT pid, backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()
    `);
    return { pid: row.pid, backendStart: row.backend_start };
  }

  const result = {
    counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
    reviewCreatedCount: 1, reviewSupersededCount: 0, publicViewUpdatedCount: 0,
  };

  it('같은 웹 요청과 활성 출처를 중복 접수하지 않고 종료 후 같은 요청을 조회한다', async () => {
    const session = await owner();
    const requestId = randomUUID();
    const run = await repository.createAccepted(database.manager, {
      trigger: 'WEB', requestId, requestedBy: 'admin', owner: session,
    });
    expect(run).toMatchObject({
      source: 'youthcenter', trigger: 'WEB', requestId, requestedBy: 'admin',
      status: 'ACCEPTED', stage: 'LOCK', commitOutcome: 'NOT_COMMITTED', failures: [],
      ownerPid: session.pid,
    });
    expect(run.acceptedAt).toBeInstanceOf(Date);
    expect(await repository.findByRequestId(database.manager, requestId)).toMatchObject({ id: run.id });
    expect(await repository.findActiveByOwner(database.manager, session)).toMatchObject({ id: run.id });
    await expect(repository.createAccepted(database.manager, {
      trigger: 'WEB', requestId, requestedBy: 'admin', owner: session,
    })).rejects.toMatchObject({ code: '23505' });
    await expect(repository.createAccepted(database.manager, {
      trigger: 'CLI', requestId: null, requestedBy: null, owner: session,
    })).rejects.toMatchObject({ code: '23505' });

    await repository.markFailed(database.manager, run.id, session, 'API', [{ stage: 'API', reason: 'REQUEST_FAILED' }]);
    expect(await repository.findActiveByOwner(database.manager, session)).toBeNull();
    expect(await repository.findByRequestId(database.manager, requestId)).toMatchObject({ id: run.id, status: 'FAILED' });
    const next = await repository.createAccepted(database.manager, {
      trigger: 'CLI', requestId: null, requestedBy: null, owner: session,
    });
    expect(next.id).not.toBe(run.id);
  });

  it('소유 세션과 이전 상태가 다른 갱신을 거부하고 완료 상태를 보존한다', async () => {
    const session = await owner();
    const wrongSession = { ...session, pid: session.pid + 1 };
    const run = await repository.createAccepted(database.manager, {
      trigger: 'CRON', requestId: null, requestedBy: null, owner: session,
    });
    await expect(repository.markRunning(database.manager, run.id, wrongSession))
      .rejects.toBeInstanceOf(IngestionRunStateConflictError);
    expect(await repository.findActiveByOwner(database.manager, wrongSession)).toBeNull();
    await repository.markRunning(database.manager, run.id, session);
    await expect(repository.markRunning(database.manager, run.id, session))
      .rejects.toBeInstanceOf(IngestionRunStateConflictError);
    await repository.updateStage(database.manager, run.id, session, 'API');
    await repository.markCommitUnknown(database.manager, run.id, session);
    await database.manager.transaction(async (manager) => {
      await repository.saveCommittedResult(manager, run.id, session, result, new Date());
    });
    await repository.markSuccess(database.manager, run.id, session);
    await expect(repository.updateStage(database.manager, run.id, session, 'LOCK'))
      .rejects.toBeInstanceOf(IngestionRunStateConflictError);
    await expect(repository.markInterrupted(database.manager, run.id, session, [{ stage: 'RUN_STATE', reason: 'PROCESS_ENDED' }]))
      .rejects.toBeInstanceOf(IngestionRunStateConflictError);
    await expect(repository.markFailed(database.manager, run.id, session, 'LOG', [{ stage: 'LOG', reason: 'LATE_ERROR' }]))
      .rejects.toBeInstanceOf(IngestionRunStateConflictError);
    expect(await repository.findById(database.manager, run.id)).toMatchObject({
      status: 'SUCCESS', stage: 'COMPLETE', commitOutcome: 'COMMITTED', result, failures: [],
    });
  });

  it('확정 결과는 같은 트랜잭션에서만 저장하고 롤백 시 증거를 남기지 않는다', async () => {
    const session = await owner();
    const run = await repository.createAccepted(database.manager, {
      trigger: 'CLI', requestId: null, requestedBy: null, owner: session,
    });
    await repository.markRunning(database.manager, run.id, session);
    await repository.markCommitUnknown(database.manager, run.id, session);
    await expect(repository.saveCommittedResult(database.manager, run.id, session, result, new Date()))
      .rejects.toThrow('트랜잭션');
    await expect(database.manager.transaction(async (manager) => {
      await repository.saveCommittedResult(manager, run.id, session, result, new Date());
      throw new Error('정책 저장 취소');
    })).rejects.toThrow('정책 저장 취소');
    expect(await repository.findById(database.manager, run.id)).toMatchObject({
      status: 'RUNNING', commitOutcome: 'UNKNOWN', result: null, collectedAt: null,
    });
    await repository.markNotCommitted(database.manager, run.id, session);
    expect(await repository.findById(database.manager, run.id)).toMatchObject({
      status: 'RUNNING', commitOutcome: 'NOT_COMMITTED', result: null,
    });
  });

  it('원문 오류를 거부하고 DB 반영 완료 후 실패와 중단에서도 확정 건수를 보존한다', async () => {
    const session = await owner();
    const first = await repository.createAccepted(database.manager, {
      trigger: 'CLI', requestId: null, requestedBy: null, owner: session,
    });
    await repository.markRunning(database.manager, first.id, session);
    await repository.markCommitUnknown(database.manager, first.id, session);
    await database.manager.transaction(async (manager) => {
      await repository.saveCommittedResult(manager, first.id, session, result, new Date());
    });
    await expect(repository.markFailed(database.manager, first.id, session, 'DATABASE', [
      { stage: 'DATABASE', reason: 'raw SQL password=secret' },
    ])).rejects.toThrow('허용되지 않은 수집 실패 정보');
    await expect(repository.markFailed(database.manager, first.id, session, 'DATABASE', [
      { stage: 'DATABASE', reason: 'QUERY_FAILED', raw: 'password=secret' } as never,
    ])).rejects.toThrow('허용되지 않은 수집 실패 정보');
    expect((await repository.findById(database.manager, first.id))?.status).toBe('RUNNING');
    await repository.markFailed(database.manager, first.id, session, 'LOG', [
      { stage: 'LOG', reason: 'FILE_AND_FALLBACK_FAILED' },
    ]);
    expect(await repository.findById(database.manager, first.id)).toMatchObject({
      status: 'FAILED', commitOutcome: 'COMMITTED', result,
    });
    const second = await repository.createAccepted(database.manager, {
      trigger: 'CRON', requestId: null, requestedBy: null, owner: session,
    });
    await repository.markInterrupted(database.manager, second.id, session, [
      { stage: 'RUN_STATE', reason: 'PROCESS_ENDED' },
    ]);
    expect(await repository.findById(database.manager, second.id)).toMatchObject({
      status: 'INTERRUPTED', finishedAt: null, commitOutcome: 'NOT_COMMITTED',
    });
  });
});
