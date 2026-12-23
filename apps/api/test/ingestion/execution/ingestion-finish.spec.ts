import { IngestionError } from '../../../src/modules/ingestion/errors/ingestion-error';
import { DataSource } from 'typeorm';
import { parseEnvironment } from '../../../src/common/environment';
import { IngestionRunRepository } from '../../../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionRunsService } from '../../../src/modules/ingestion/services/ingestion-runs.service';
import { IngestionLogService } from '../../../src/modules/ingestion/services/ingestion-log.service';
import type { IngestionLogEntry } from '../../../src/modules/ingestion/services/ingestion-log.service';
import { IngestionConnection } from '../../../src/modules/ingestion/connection/ingestion-connection';
import { IngestionLockService } from '../../../src/modules/ingestion/connection/ingestion-lock.service';

/** 응답이 늦거나 없는 종료 작업의 클라이언트 시간 제한 검증 */
describe('종료 기록 대기 상한', () => {
  const environment = parseEnvironment({ DATABASE_URL: 'postgresql://unit@localhost/test' });
  const owner = { source: 'youthcenter' as const, pid: 1, backendStart: '2026-11-22 00:00:00+00' };
  const entry: IngestionLogEntry = { runId: 'id', event: 'RUN_FINISHED', source: 'youthcenter', trigger: 'CLI', stage: 'DATABASE', status: 'RUNNING',
    counts: null, missingCount: null, reviewCreatedCount: null, reviewSupersededCount: null,
    commitOutcome: 'UNKNOWN', saved: null, saveAttempts: 1 };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  /** 실제 QueryRunner의 메서드 경계를 모의 응답으로 대체 */
  function fixture() {
    const source = new DataSource({ type: 'postgres' });
    const runner = source.createQueryRunner();
    jest.spyOn(source, 'createQueryRunner').mockReturnValue(runner);
    const destroy = jest.fn();
    const discard = jest.fn(async () => {});
    Object.assign(runner, { releasePostgresConnection: discard });
    const connect = jest.spyOn(runner, 'connect').mockResolvedValue({ connection: { stream: { destroy } } });
    const query = jest.spyOn(runner, 'query').mockResolvedValue([]);
    const release = jest.spyOn(runner, 'release').mockResolvedValue();
    const runs = new IngestionRunRepository();
    const lock = jest.spyOn(runs, 'lockForFinish').mockResolvedValue({ status: 'RUNNING', commitOutcome: 'COMMITTED', result: {
      counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 }, reviewCreatedCount: 1, reviewSupersededCount: 0,
    } } as never);
    const success = jest.spyOn(runs, 'markSuccess').mockResolvedValue();
    const failed = jest.spyOn(runs, 'markFailed').mockResolvedValue();
    const logs = new IngestionLogService(environment);
    const write = jest.spyOn(logs, 'write').mockResolvedValue();
    const service = new IngestionRunsService(runs, logs, new IngestionLockService(source));
    const original = source.driver.createQueryRunner('master');
    const cleanup = jest.spyOn(original, 'release').mockResolvedValue();
    const connection = new IngestionConnection(original);
    return { service, lock, connection, cleanup, connect, query, release, discard, destroy, write, success, failed };
  }

  it.each(['CONNECT', 'QUERY', 'COMMIT', 'RELEASE'] as const)('%s 무응답에서 정리를 계속하고 늦은 후속 SQL을 차단한다', async (stage) => {
    const f = fixture();
    const pending = new Promise<never>(() => {});
    if (stage === 'CONNECT') f.connect.mockReturnValueOnce(pending);
    if (stage === 'QUERY') f.query.mockReturnValueOnce(pending);
    if (stage === 'COMMIT') f.query.mockImplementation(async (sql) => sql === 'COMMIT' ? pending : []);
    if (stage === 'RELEASE') f.release.mockReturnValueOnce(pending);
    const outcome = f.service.finish(entry, owner, f.connection, []).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeInstanceOf(IngestionError);
    expect(f.cleanup).toHaveBeenCalledTimes(1);
    expect(f.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(false);
    if (stage !== 'CONNECT') expect(f.discard).toHaveBeenCalledTimes(1);
    if (stage !== 'RELEASE') expect(f.release).not.toHaveBeenCalled();
  });

  it('종료 트랜잭션의 20초가 지나면 늦게 얻은 행 잠금으로 갱신하지 않는다', async () => {
    const f = fixture();
    let resume!: () => void;
    f.lock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { resume = resolve; });
      return { status: 'RUNNING', commitOutcome: 'COMMITTED' } as never;
    });
    const outcome = f.service.finish(entry, owner, f.connection, []).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(20000);
    expect(await outcome).toMatchObject({ stage: 'RUN_STATE', reason: 'OPERATION_TIMEOUT' });
    resume(); await jest.advanceTimersByTimeAsync(0);
    expect(f.success).not.toHaveBeenCalled();
    expect(f.failed).not.toHaveBeenCalled();
    expect(f.discard).toHaveBeenCalledTimes(1);
    expect(f.cleanup).toHaveBeenCalledTimes(1);
  });

  it('정리 중 추가된 오류를 종료 행에 포함한다', async () => {
    const f = fixture();
    const errors: unknown[] = [];
    f.cleanup.mockImplementation(async () => { errors.push(new IngestionError('LOCK_RELEASE', 'UNLOCK_FAILED')); });
    await f.service.finish(entry, owner, f.connection, errors);
    expect(f.failed).toHaveBeenCalledWith(expect.anything(), 'id', owner, 'LOCK_RELEASE', [{ stage: 'LOCK_RELEASE', reason: 'UNLOCK_FAILED' }]);
    expect(f.success).not.toHaveBeenCalled();
  });
});
