import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';
import type { DataSource, QueryRunner } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import { IngestionRun } from '../../../src/modules/ingestion/entities/ingestion-run.entity';
import { IngestionRunRepository } from '../../../src/modules/ingestion/repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../../../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionRunsService, IngestionRunRecoveryError } from '../../../src/modules/ingestion/services/ingestion-runs.service';
import { ingestionLockKeys } from '../../../src/modules/ingestion/connection/ingestion-connection';
import { IngestionLockService } from '../../../src/modules/ingestion/connection/ingestion-lock.service';
import { IngestionLogService } from '../../../src/modules/ingestion/services/ingestion-log.service';
import type { IngestionLogEntry } from '../../../src/modules/ingestion/services/ingestion-log.service';

/** 실행 기록 정리 진입점을 실제 별도 PostgreSQL 연결과 독립 소유 프로세스로 검증 */
describe('재시작 후 수집 상태 확인과 실행 기록 정리', () => {
  const environment = loadEnvironment();
  const name = `mvp3_step23_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(environment.DATABASE_URL);
  url.pathname = `/${name}`;
  const repository = new IngestionRunRepository();
  let host: DataSource;
  let db: DataSource;
  let created = false;
  let service: IngestionRunsService;
  let lock: IngestionLockService;
  let logs: IngestionLogService;
  const children: ChildProcess[] = [];
  const result = { counts: { NEW: 2, CHANGED: 1, UNCHANGED: 3, MISSING: 4 },
    reviewCreatedCount: 3, reviewSupersededCount: 1 };

  beforeAll(async () => {
    host = createDataSource(environment).setOptions({ entities: [], migrations: [] });
    await host.initialize();
    await host.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    db = createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({
      entities: [IngestionRun], });
    await db.initialize(); await db.runMigrations();
  });
  beforeEach(async () => {
    await db.query('TRUNCATE ingestion_runs');
    lock = new IngestionLockService(db);
    logs = new IngestionLogService(environment);
    jest.spyOn(logs, 'write').mockResolvedValue();
    service = new IngestionRunsService(repository, logs, lock);
  });
  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
        child.kill('SIGKILL'); await ended;
      }
    }
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    try { if (db?.isInitialized) await db.destroy(); }
    finally {
      try { if (created) await host.query(`DROP DATABASE "${name}" WITH (FORCE)`); }
      finally { if (host?.isInitialized) await host.destroy(); }
    }
  });

  /** 실제 잠금 연결에서 접수, 시작 또는 원자적 반영 증거 준비 */
  async function prepare(runner: QueryRunner, state: 'ACCEPTED' | 'RUNNING' | 'UNKNOWN' | 'COMMITTED') {
    const owner = await lock.getOwner(runner);
    const run = await repository.createAccepted(runner.manager, { trigger: 'CLI', requestId: null, requestedBy: null, owner });
    if (state !== 'ACCEPTED') await repository.markRunning(runner.manager, run.id, owner);
    if (state === 'UNKNOWN' || state === 'COMMITTED') await repository.markCommitUnknown(runner.manager, run.id, owner);
    if (state === 'COMMITTED') {
      await runner.startTransaction();
      const [{ now }] = await runner.query('SELECT clock_timestamp() AS now');
      await repository.saveCommittedResult(runner.manager, run.id, owner, result, now);
      await runner.commitTransaction();
    }
    return { id: run.id, owner };
  }

  /** 종료 시각, 오류와 확정 건수를 포함해 실제 DB 행의 핵심 필드를 읽음 */
  async function readback(id: string) {
    const [row] = await db.query(`SELECT id, status, stage, commit_outcome, result, failures,
      finished_at, updated_at FROM ingestion_runs WHERE id = $1`, [id]);
    return row;
  }

  it('기록이 없으면 잠금 해제 후 대기 상태를 반환한다', async () => {
    expect(await service.recover()).toEqual({ isRunning: false, activityWarning: null, currentRun: null, lastRun: null });
    await expect(lock.runWithLock(async () => true)).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it.each(['ACCEPTED', 'RUNNING', 'BEFORE_COMMIT', 'AFTER_COMMIT'])(
    '%s 단계의 독립 프로세스를 종료하고 새 서비스에서 실제 반영 상태를 판정하고 기록을 정리한다', async (mode) => {
      const child = spawn(process.execPath, [join(__dirname, '../../fixtures/ingestion-recovery-worker.cjs'), mode], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, DATABASE_URL: url.href },
      });
      children.push(child);
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const { id, owner } = await new Promise<{ id: string; owner: IngestionRunOwner }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('소유 프로세스 준비 시간 초과')), 10000);
        child.once('message', (message) => { clearTimeout(timer); resolve(message as { id: string; owner: IngestionRunOwner }); });
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('소유 프로세스 조기 종료')); });
      });
      const before = await readback(id);
      // API 재생성과 같은 별도 서비스 및 연결은 살아 있는 CLI 소유자를 중단으로 판정할 수 없음
      const restarted = new IngestionRunsService(repository, logs, new IngestionLockService(db));
      expect(await restarted.recover()).toMatchObject({ isRunning: true, activityWarning: null,
        currentRun: { id, trigger: 'CLI', ownerPid: owner.pid } });
      expect(await readback(id)).toEqual(before);
      child.kill('SIGKILL'); await closed;
      // 소켓 종료 요청만으로 판정하지 않고 실제 DB 세션 소멸을 관찰
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await db.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [owner.pid]);
        if (rows.length === 0) break;
        await delay(10);
      }
      const recovered = await restarted.recover();
      expect(recovered).toMatchObject({ isRunning: false, activityWarning: null, currentRun: null,
        lastRun: { id, status: 'INTERRUPTED', finishedAt: null, stage: 'RUN_STATE',
          commitOutcome: mode === 'AFTER_COMMIT' ? 'COMMITTED' : 'NOT_COMMITTED',
          result: mode === 'AFTER_COMMIT' ? result : null,
          failures: [{ stage: 'RUN_STATE', reason: 'PROCESS_INTERRUPTED' }] } });
      const after = await readback(id);
      expect(await restarted.recover()).toEqual(recovered);
      expect(await readback(id)).toEqual(after);
      if (mode === 'AFTER_COMMIT') console.info('STEP23_DB_EVIDENCE', JSON.stringify({ before, after }));
    }, 20000,
  );

  it.each(['pid', 'backendStart', 'none'] as const)('잠금과 활성 행의 %s 불일치는 실행 정보 확인 중으로 반환한다', async (mismatch) => {
    await lock.runWithLock(async (runner) => {
      let id: string | undefined;
      if (mismatch !== 'none') {
        ({ id } = await prepare(runner, 'UNKNOWN'));
        if (mismatch === 'pid') await runner.query('UPDATE ingestion_runs SET owner_pid = owner_pid + 1 WHERE id = $1', [id]);
        else await runner.query("UPDATE ingestion_runs SET owner_backend_start = owner_backend_start - interval '1 microsecond' WHERE id = $1", [id]);
        // 오래된 기록도 실제 잠금 소유자 확인 전에는 중단 처리할 수 없음
        await runner.query("UPDATE ingestion_runs SET accepted_at = accepted_at - interval '1 year' WHERE id = $1", [id]);
      }
      expect(await service.recover()).toMatchObject({ isRunning: true, activityWarning: 'LOCK_WITHOUT_RUN', currentRun: null });
      if (id) expect(await readback(id)).toMatchObject({ status: 'RUNNING', commit_outcome: 'UNKNOWN' });
    });
    expect(await service.recover()).toMatchObject({ isRunning: false });
  });

  it('다른 DB와 다른 키의 잠금을 현재 수집 잠금으로 오인하지 않는다', async () => {
    await lock.runWithLock(async (runner) => { await prepare(runner, 'UNKNOWN'); });
    const otherDatabase = host.createQueryRunner();
    const otherKey = db.createQueryRunner();
    try {
      await otherDatabase.query('SELECT pg_advisory_lock($1::bigint)', [ingestionLockKeys.youthcenter]);
      await otherKey.query('SELECT pg_advisory_lock($1::bigint)', ['202610180002']);
      expect(await service.recover()).toMatchObject({ isRunning: false, lastRun: { status: 'INTERRUPTED', commitOutcome: 'NOT_COMMITTED' } });
    } finally {
      await otherDatabase.query('SELECT pg_advisory_unlock($1::bigint)', [ingestionLockKeys.youthcenter]);
      await otherKey.query('SELECT pg_advisory_unlock($1::bigint)', ['202610180002']);
      await otherDatabase.release(); await otherKey.release();
    }
  });

  it.each(['FAILED', 'INTERRUPTED'] as const)('%s에 남은 UNKNOWN만 정리하고 종료 시각과 오류를 보존한다', async (status) => {
    let id = '';
    await lock.runWithLock(async (runner) => {
      const prepared = await prepare(runner, 'UNKNOWN'); id = prepared.id;
      await repository.markFailed(runner.manager, id, prepared.owner, 'DATABASE', [{ stage: 'DATABASE', reason: 'OPERATION_TIMEOUT' }]);
      if (status === 'INTERRUPTED') await runner.query("UPDATE ingestion_runs SET status = 'INTERRUPTED', finished_at = NULL WHERE id = $1", [id]);
      expect(await service.recover()).toMatchObject({ isRunning: true, currentRun: null, activityWarning: 'LOCK_WITHOUT_RUN' });
      expect(await readback(id)).toMatchObject({ status, commit_outcome: 'UNKNOWN' });
    });
    const before = await readback(id);
    await service.recover();
    const after = await readback(id);
    expect(after).toEqual({ ...before, commit_outcome: 'NOT_COMMITTED', updated_at: expect.any(Date) });
    expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
    expect((await service.recover()).lastRun?.status).toBe(status);
  });

  it.each([true, false])('종료 행 잠금 뒤 확정된 %s 결과를 다시 읽고 중단으로 덮어쓰지 않는다', async (success) => {
    let pending!: ReturnType<IngestionRunsService['recover']>;
    let id = '';
    let owner!: IngestionRunOwner;
    const entry: IngestionLogEntry = { runId: '', event: 'RUN_FINISHED', source: 'youthcenter', trigger: 'CLI', stage: 'DATABASE', status: 'RUNNING',
      commitOutcome: 'UNKNOWN', saved: null, counts: null, missingCount: null, reviewCreatedCount: null,
      reviewSupersededCount: null, saveAttempts: 1 };
    const verifyWaiting = async () => {
      let completed = false;
      pending = service.recover().then((value) => { completed = true; return value; });
      // 행 잠금 대기를 DB에서 확인한 다음에만 기존 종료 트랜잭션을 진행
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await db.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'");
        if (rows.length) { waiting = true; break; }
        await delay(10);
      }
      expect(waiting).toBe(true); expect(completed).toBe(false);
    };
    const mark = repository.markSuccess.bind(repository);
    const fail = repository.markFailed.bind(repository);
    jest.spyOn(repository, 'markSuccess').mockImplementationOnce(async (...args) => { await verifyWaiting(); await mark(...args); });
    jest.spyOn(repository, 'markFailed').mockImplementationOnce(async (...args) => { await verifyWaiting(); await fail(...args); });
    const connection = lock.createConnection();
    await connection.connect();
    expect(await connection.tryLock()).toBe(true);
    ({ id, owner } = await prepare(connection.runner, 'COMMITTED'));
    await service.finish({ ...entry, runId: id }, owner, connection, success ? [] : [new Error('종료 오류')]);
    expect(await pending).toMatchObject({ isRunning: false, lastRun: { id, status: success ? 'SUCCESS' : 'FAILED', commitOutcome: 'COMMITTED', result } });
  });

  it('실행 기록 정리와 새 접수를 같은 잠금 연결에서 이어가 활성 행 유일성을 유지한다', async () => {
    let previous = '';
    await lock.runWithLock(async (runner) => { previous = (await prepare(runner, 'UNKNOWN')).id; });
    await lock.runWithLock(async (runner) => {
      await service.recoverWhileLocked(runner);
      expect(await readback(previous)).toMatchObject({ status: 'INTERRUPTED', commit_outcome: 'NOT_COMMITTED' });
      const next = await prepare(runner, 'ACCEPTED');
      expect(await service.recover()).toMatchObject({ isRunning: true, currentRun: { id: next.id } });
      expect((await db.query("SELECT id FROM ingestion_runs WHERE status IN ('ACCEPTED', 'RUNNING')"))).toHaveLength(1);
    });
  });

  it('정부24의 확정 증거는 중단으로 복구하고 진행 중인 온통청년의 소유 세션은 유지한다', async () => {
    const gov = lock.createConnection({ source: 'gov24' });
    const errors: unknown[] = [];
    await gov.connect();
    try {
      expect(await gov.tryLock()).toBe(true);
      const owner = await lock.getOwner(gov.runner, 'gov24');
      const run = await repository.createAccepted(gov.runner.manager, { trigger: 'CLI', owner, requestId: null, requestedBy: null });
      await repository.markRunning(gov.runner.manager, run.id, owner);
      await repository.markCommitUnknown(gov.runner.manager, run.id, owner);
      await gov.runner.startTransaction();
      await repository.saveCommittedResult(gov.runner.manager, run.id, owner, result, new Date());
      await gov.runner.commitTransaction();
      await gov.close(errors);
      await lock.runWithLock(async (runner) => {
        const youth = await prepare(runner, 'RUNNING');
        const recovered = await service.findStatus({ source: 'gov24' });
        expect(recovered).toMatchObject({ isRunning: false, lastSuccessfulRun: null, lastRun: {
          id: run.id, status: 'INTERRUPTED', commitOutcome: 'COMMITTED', result,
        } });
        expect((await service.findStatus({ source: 'gov24' })).lastRun).toEqual(recovered.lastRun);
        expect(await service.recover('youthcenter')).toMatchObject({ isRunning: true, currentRun: { id: youth.id } });
      });
    } finally {
      await gov.endTransaction(errors);
      await gov.close(errors);
    }
    expect(errors).toEqual([]);
  });

  it('잠금 없는 연결의 중단 정리를 거부한다', async () => {
    const runner = db.createQueryRunner();
    try { await expect(service.recoverWhileLocked(runner)).rejects.toMatchObject({ stage: 'LOCK', reason: 'ACQUIRE_FAILED' }); }
    finally { await runner.release(); }
  });

  it('잠금 검사나 증거 읽기 실패는 상태 확인 불가이며 후속 조회에서 상태를 재확인하고 실행 기록을 정리한다', async () => {
    let id = '';
    await lock.runWithLock(async (runner) => { id = (await prepare(runner, 'UNKNOWN')).id; });
    jest.spyOn(lock, 'findOwner').mockRejectedValueOnce(new Error('비공개 DB 오류'));
    expect(await service.recover()).toMatchObject({ isRunning: null, activityWarning: 'STATE_UNVERIFIED', currentRun: null,
      lastRun: { id, status: 'RUNNING', commitOutcome: 'UNKNOWN' } });
    jest.spyOn(repository, 'lockForRecovery').mockImplementationOnce(async (manager) => manager.query('SELECT * FROM missing_recovery_table'));
    expect(await service.recover()).toMatchObject({ isRunning: null, activityWarning: 'STATE_UNVERIFIED', lastRun: { id, commitOutcome: 'UNKNOWN' } });
    expect(await service.recover()).toMatchObject({ isRunning: false, lastRun: { id, status: 'INTERRUPTED', commitOutcome: 'NOT_COMMITTED' } });
  });

  it('DB 전체 조회 실패를 빈 기록이나 대기 상태 대신 503 오류로 전달한다', async () => {
    const unavailable = createDataSource({ ...environment, DATABASE_URL: url.href }).setOptions({ entities: [IngestionRun] });
    const disconnected = new IngestionRunsService(repository, logs, new IngestionLockService(unavailable));
    const error = await disconnected.recover().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(IngestionRunRecoveryError);
    expect((error as IngestionRunRecoveryError).getStatus()).toBe(503);
    expect(await service.recover()).toMatchObject({ isRunning: false });
  });

  it('실제 DB 응답이 30초를 넘으면 연결을 폐기하고 후속 실행 기록 정리 전까지 UNKNOWN을 보존한다', async () => {
    let id = '';
    await lock.runWithLock(async (runner) => { id = (await prepare(runner, 'UNKNOWN')).id; });
    const before = await readback(id);
    const find = repository.lockForRecovery.bind(repository);
    jest.spyOn(repository, 'lockForRecovery').mockImplementationOnce(async (manager) => {
      await manager.query('SELECT pg_sleep(31)');
      return find(manager);
    });
    const mark = jest.spyOn(repository, 'markInterrupted');
    const began = Date.now();
    expect(await service.recover()).toMatchObject({ isRunning: null, activityWarning: 'STATE_UNVERIFIED',
      lastRun: { id, status: 'RUNNING', commitOutcome: 'UNKNOWN' } });
    expect(Date.now() - began).toBeLessThan(31000);
    expect(await readback(id)).toEqual(before);
    await delay(1200);
    expect(mark).not.toHaveBeenCalled();
    expect(await service.recover()).toMatchObject({ isRunning: false,
      lastRun: { id, status: 'INTERRUPTED', commitOutcome: 'NOT_COMMITTED' } });
  }, 40000);

  it.each([true, false])('COMMIT 응답 유실과 후속 ROLLBACK 성공을 미반영의 증거로 쓰지 않는다: 실제 확정 %s', async (committed) => {
    let id = '';
    await lock.runWithLock(async (runner) => {
      const prepared = await prepare(runner, 'UNKNOWN'); id = prepared.id;
      await runner.startTransaction();
      const [{ now }] = await runner.query('SELECT clock_timestamp() AS now');
      await repository.saveCommittedResult(runner.manager, id, prepared.owner, result, now);
      // DB COMMIT 성공 후 응답만 유실한 경우와 COMMIT이 전송되지 않은 경우를 각각 재현
      if (committed) await runner.query('COMMIT');
      await runner.rollbackTransaction();
      const current = await service.recover();
      expect(current).toMatchObject({ isRunning: true, currentRun: { id, status: 'RUNNING',
        commitOutcome: committed ? 'COMMITTED' : 'UNKNOWN' } });
    });
    expect(await service.recover()).toMatchObject({ isRunning: false, lastRun: { id, status: 'INTERRUPTED',
      commitOutcome: committed ? 'COMMITTED' : 'NOT_COMMITTED', result: committed ? result : null } });
  });
});
