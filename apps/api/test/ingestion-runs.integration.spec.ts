import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { loadEnvironment } from '../src/common/environment';
import { createDataSource } from '../src/database/data-source';
import { CreateIngestionRuns1795114800000 } from '../src/database/migrations/1795114800000-create-ingestion-runs';
import { IngestionRun } from '../src/modules/ingestion/entities/ingestion-run.entity';
import { IngestionRunRepository } from '../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionRunsService } from '../src/modules/ingestion/services/ingestion-runs.service';
import { IngestionLockService, IngestionLockError } from '../src/modules/ingestion/services/ingestion-lock.service';
import { IngestionLogService, IngestionLogError } from '../src/modules/ingestion/services/ingestion-log.service';
import type { IngestionLogEntry } from '../src/modules/ingestion/services/ingestion-log.service';

/** 실제 실행 행 잠금과 확정 결과 보존 및 종료 경쟁 검증 */
describe('수집 실행 종료', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step22_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(environment.DATABASE_URL);
  url.pathname = `/${name}`;
  const repository = new IngestionRunRepository();
  let host: DataSource;
  let db: DataSource;
  let created = false;
  let service: IngestionRunsService;
  let log: IngestionLogService;
  let write: jest.SpiedFunction<IngestionLogService['write']>;
  const result = { counts: { NEW: 2, CHANGED: 0, UNCHANGED: 0, MISSING: 1 },
    reviewCreatedCount: 2, reviewSupersededCount: 0, publicViewUpdatedCount: 0 };
  const entry: IngestionLogEntry = { runId: '', event: 'RUN_FINISHED', stage: 'DATABASE', status: 'RUNNING',
    commitOutcome: 'UNKNOWN', saved: null, counts: null, missingCount: null, reviewCreatedCount: null,
    reviewSupersededCount: null, publicViewUpdatedCount: null, saveAttempts: 1 };

  beforeAll(async () => {
    host = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    db = createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({ entities: [IngestionRun], migrations: [CreateIngestionRuns1795114800000] });
    await db.initialize(); await db.runMigrations();
  });
  beforeEach(async () => {
    await db.query('TRUNCATE ingestion_runs');
    log = new IngestionLogService(environment);
    write = jest.spyOn(log, 'write').mockResolvedValue();
    service = new IngestionRunsService(db, repository, log, new IngestionLockService(db));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (db?.isInitialized) await db.destroy(); }
    finally {
      try { if (created) await host.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
      finally { if (host?.isInitialized) await host.destroy(); }
    }
  });

  /** 잠금 연결에서 실제 실행과 반영 증거를 준비 */
  async function execute(committed = true, errors: unknown[] = []) {
    let id = '';
    let owner!: { pid: number; backendStart: string };
    const outcome = await new IngestionLockService(db).runWithLock(async () => true, {
      onAcquired: async (runner, session) => {
        owner = session;
        const run = await repository.createAccepted(runner.manager, { trigger: 'CLI', requestId: null, requestedBy: null, owner });
        id = run.id;
        await repository.markRunning(runner.manager, id, owner);
        if (committed) {
          await repository.markCommitUnknown(runner.manager, id, owner);
          await runner.startTransaction();
          await repository.saveCommittedResult(runner.manager, id, owner, result, new Date());
          await runner.commitTransaction();
        }
      },
      finish: (cleanup, cleanupErrors) => service.finish(id, owner, entry, cleanup, [...errors, ...cleanupErrors]),
    }).catch((error: unknown) => error);
    return { id, owner, outcome, run: await repository.findById(db.manager, id) };
  }

  it('메모리의 UNKNOWN 대신 실제 확정 증거로 성공과 로그를 저장한다', async () => {
    const { run, id } = await execute();
    expect(run).toMatchObject({ status: 'SUCCESS', commitOutcome: 'COMMITTED', result, failures: [] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ runId: id, saved: true, counts: { NEW: 2, CHANGED: 0, UNCHANGED: 0 } }), expect.anything());
  });
  it('정리 실패에도 확정 결과를 보존하고 안전한 원인을 저장한다', async () => {
    const { run } = await execute(true, [new IngestionLockError('LOCK_RELEASE', 'UNLOCK_FAILED')]);
    expect(run).toMatchObject({ status: 'FAILED', commitOutcome: 'COMMITTED', result,
      failures: [{ stage: 'LOCK_RELEASE', reason: 'UNLOCK_FAILED' }] });
  });
  it('로그 실패는 FAILED로 기록하고 반영 증거를 유지한다', async () => {
    write.mockRejectedValueOnce(new IngestionLogError());
    const { run, outcome } = await execute();
    expect(outcome).toBeInstanceOf(AggregateError);
    expect(run).toMatchObject({ status: 'FAILED', commitOutcome: 'COMMITTED', result,
      failures: [{ stage: 'LOG', reason: 'FILE_AND_FALLBACK_FAILED' }] });
  });
  it('파일 시간 초과 뒤 대체 기록 성공도 시간 초과 원인을 보존한다', async () => {
    write.mockImplementationOnce(async (_entry, options) => { options!.onFailure('OPERATION_TIMEOUT'); });
    const { run } = await execute();
    expect(run).toMatchObject({ status: 'FAILED', result, failures: [{ stage: 'LOG', reason: 'OPERATION_TIMEOUT' }] });
  });
  it('증거 없는 실행을 성공으로 바꾸지 않는다', async () => {
    const { run } = await execute(false);
    expect(run).toMatchObject({ status: 'FAILED', commitOutcome: 'NOT_COMMITTED', result: null });
  });
  it('종료 기록 실패 뒤에도 수집 잠금을 반환하고 대체 로그를 남긴다', async () => {
    jest.spyOn(repository, 'markSuccess').mockRejectedValueOnce(new Error('private SQL'));
    const { run } = await execute();
    expect(run).toMatchObject({ status: 'RUNNING', commitOutcome: 'COMMITTED', result });
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'FAILED', stage: 'RUN_STATE' }), expect.objectContaining({ fallbackOnly: true }));
    expect(JSON.stringify(write.mock.calls)).not.toContain('private SQL');
    await expect(new IngestionLockService(db).runWithLock(async () => true)).resolves.toMatchObject({ status: 'COMPLETED' });
  });
  it('다음 실행은 이전 종료 행 잠금 뒤 최종 상태를 읽고 새 접수를 생성한다', async () => {
    let next!: Promise<unknown>;
    let previous: IngestionRun | null = null;
    let accepted: IngestionRun | undefined;
    write.mockImplementationOnce(async (record) => {
      let observed = false;
      const lock = new IngestionLockService(db);
      next = lock.runWithLock(async (runner) => {
        const owner = await lock.getOwner(runner);
        await runner.startTransaction();
        previous = await runner.manager.getRepository(IngestionRun).createQueryBuilder('run')
          .where('run.id = :id', { id: record.runId }).setLock('pessimistic_write').getOne();
        observed = true;
        accepted = await repository.createAccepted(runner.manager, { trigger: 'CRON', requestId: null, requestedBy: null, owner });
        await runner.commitTransaction();
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(observed).toBe(false);
    });
    const { id } = await execute();
    await next;
    expect(previous).toMatchObject({ id, status: 'SUCCESS', result });
    expect(accepted).toMatchObject({ status: 'ACCEPTED', trigger: 'CRON' });
    expect(accepted?.id).not.toBe(id);
  });
  it('이미 종료한 실행은 지연된 종료 호출로 덮어쓰지 않는다', async () => {
    const { id, owner, run } = await execute();
    const cleanup = jest.fn(async () => {});
    await expect(service.finish(id, owner, entry, cleanup, [new Error('late')])).rejects.toBeInstanceOf(AggregateError);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await repository.findById(db.manager, id)).toEqual(run);
  });
  it('실제 DB 쿼리 무응답은 5초 뒤 폐기하고 원래 수집 잠금을 정리한다', async () => {
    const lock = repository.lockForFinish.bind(repository);
    jest.spyOn(repository, 'lockForFinish').mockImplementationOnce(async (...args) => {
      await args[0].query('SELECT pg_sleep(6)');
      return lock(...args);
    });
    const { run, outcome } = await execute();
    expect(outcome).toBeInstanceOf(AggregateError);
    expect(run).toMatchObject({ status: 'RUNNING', result });
    await expect(new IngestionLockService(db).runWithLock(async () => true)).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('종료 COMMIT 응답을 잃어도 이미 확정한 종료 상태와 집계를 되돌리지 않는다', async () => {
    const mark = repository.markSuccess.bind(repository);
    jest.spyOn(repository, 'markSuccess').mockImplementationOnce(async (...args) => {
      await mark(...args);
      const client: { query(...values: unknown[]): Promise<unknown> } = await args[0].queryRunner!.connect();
      const send = client.query.bind(client);
      jest.spyOn(client, 'query').mockImplementation(async (...values) => {
        const value = await send(...values);
        if (values[0] === 'COMMIT') await new Promise((resolve) => setTimeout(resolve, 6000));
        return value;
      });
    });
    const { run, outcome, id } = await execute();
    expect(outcome).toBeInstanceOf(AggregateError);
    expect(run).toMatchObject({ status: 'SUCCESS', result, commitOutcome: 'COMMITTED' });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await repository.findById(db.manager, id)).toEqual(run);
  });

});
