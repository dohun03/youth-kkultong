import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { QueryFailedError } from 'typeorm';
import { runAdminWriteTransaction } from '../../src/modules/policies/services/admin-write-transaction';

/** 늦게 응답하거나 영원히 응답하지 않는 DB 작업을 제어 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** 응답 유실과 무응답을 별도로 주입할 최소 QueryRunner */
function fixture() {
  const client = { connection: { stream: { destroy: jest.fn() } } };
  const runner = {
    isTransactionActive: false,
    manager: {} as EntityManager,
    connect: jest.fn(async () => client),
    query: jest.fn(async (_sql: string) => [{ lock_timeout: '0' }] as unknown),
    startTransaction: jest.fn(async () => { runner.isTransactionActive = true; }),
    commitTransaction: jest.fn(async () => { runner.isTransactionActive = false; }),
    rollbackTransaction: jest.fn(async () => { runner.isTransactionActive = false; }),
    release: jest.fn(async () => {}),
    releasePostgresConnection: jest.fn(async (_error: Error) => {}),
  };
  const createQueryRunner = jest.fn(() => runner);
  const source = { createQueryRunner } as unknown as DataSource;
  return { runner, client, source, createQueryRunner };
}

describe('일괄 검수의 응답 기한과 연결 폐기', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('풀 확보는 5초에 종료하고 늦게 얻은 연결을 폐기한다', async () => {
    const f = fixture(); const late = deferred<typeof f.client>();
    f.runner.connect.mockReturnValue(late.promise);
    const work = jest.fn();
    const result = runAdminWriteTransaction(f.source, work, { batch: true }).catch((error) => error);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ stage: 'CONNECT', commitOutcome: 'NOT_COMMITTED', reason: 'OPERATION_TIMEOUT' });
    late.resolve(f.client);
    await jest.advanceTimersByTimeAsync(0);
    expect(work).not.toHaveBeenCalled();
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(f.runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('SQL 무응답 10초 후 늦은 %s도 후속 SQL과 COMMIT을 실행하지 못한다', async (lateResult) => {
    const f = fixture(); const late = deferred<unknown>();
    const actualQuery = f.runner.query;
    actualQuery.mockImplementation(async (sql) => sql === 'UPDATE test' ? late.promise : [{ lock_timeout: '0' }]);
    const result = runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => {
      markWriteStarted();
      await f.runner.query('UPDATE test');
      await f.runner.query('UPDATE following');
      return 'ok';
    }, { batch: true }).catch((error) => error);
    await jest.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ stage: 'WRITE', commitOutcome: 'UNKNOWN', reason: 'OPERATION_TIMEOUT' });
    if (lateResult === 'success') late.resolve([]); else late.reject(new Error('private SQL'));
    await jest.advanceTimersByTimeAsync(0);
    expect(actualQuery.mock.calls.some(([sql]) => sql === 'UPDATE following')).toBe(false);
    expect(f.runner.commitTransaction).not.toHaveBeenCalled();
    expect(f.runner.rollbackTransaction).not.toHaveBeenCalled();
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    await expect(f.runner.query('SELECT after timeout')).rejects.toThrow('OPERATION_TIMEOUT');
  });

  it('읽기 중 무응답은 쓰기 전 실패로 반환한다', async () => {
    const f = fixture();
    f.runner.query.mockImplementation(async (sql) => sql === 'SELECT pending' ? new Promise(() => {}) : [{ lock_timeout: '0' }]);
    const result = runAdminWriteTransaction(f.source, async () => f.runner.query('SELECT pending'), { batch: true }).catch((e) => e);
    await jest.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ stage: 'READ', commitOutcome: 'NOT_COMMITTED', reason: 'OPERATION_TIMEOUT' });
  });

  it('COMMIT 무응답은 10초 후 UNKNOWN이고 늦은 성공으로 뒤집히지 않는다', async () => {
    const f = fixture(); const late = deferred<void>();
    f.runner.commitTransaction.mockReturnValue(late.promise);
    const result = runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => { markWriteStarted(); return 'ok'; }, { batch: true }).catch((e) => e);
    await jest.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ stage: 'COMMIT', commitOutcome: 'UNKNOWN', reason: 'OPERATION_TIMEOUT' });
    late.resolve(); await jest.advanceTimersByTimeAsync(0);
    expect(f.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(f.runner.release).not.toHaveBeenCalled();
  });

  it('COMMIT 연결 오류 뒤 ROLLBACK 성공도 UNKNOWN을 바꾸지 않는다', async () => {
    const f = fixture();
    f.runner.commitTransaction.mockRejectedValue(new Error('private COMMIT'));
    const result = await runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => { markWriteStarted(); }, { batch: true }).catch((e) => e);
    expect(result).toMatchObject({ stage: 'COMMIT', commitOutcome: 'UNKNOWN', rollbackConfirmed: true });
    expect(f.createQueryRunner).toHaveBeenCalledTimes(1);
  });

  it('쓰기 실패 뒤 ROLLBACK도 응답이 없으면 5초 후 연결을 폐기한다', async () => {
    const f = fixture(); f.runner.rollbackTransaction.mockReturnValue(new Promise(() => {}));
    const result = runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => { markWriteStarted(); throw new Error('private write'); }, { batch: true }).catch((e) => e);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ stage: 'WRITE', commitOutcome: 'UNKNOWN', rollbackConfirmed: false });
    expect(f.runner.release).not.toHaveBeenCalled();
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).toContain('OPERATION_TIMEOUT');
  });

  it.each(['40P01', '40001'])('%s도 ROLLBACK을 확인하지 못하면 재시도하지 않는다', async (code) => {
    const f = fixture();
    f.runner.rollbackTransaction.mockRejectedValue(new Error('private rollback'));
    const result = await runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => {
      markWriteStarted();
      throw new QueryFailedError('private SQL', [], Object.assign(new Error('private conflict'), { code }));
    }, { batch: true }).catch((e) => e);
    expect(result).toMatchObject({ stage: 'WRITE', commitOutcome: 'UNKNOWN', rollbackConfirmed: false });
    expect(f.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain('private');
  });

  it('개별 검수의 행 조회에는 일괄 검수의 2초 잠금과 10초 응답 제한을 적용하지 않는다', async () => {
    const f = fixture();
    const late = deferred<string>();
    const query = f.runner.query;
    query.mockImplementation(async (sql) => sql === 'SELECT pending' ? late.promise : [{ lock_timeout: '0' }]);
    const result = runAdminWriteTransaction(f.source, () => f.runner.query('SELECT pending'));
    await jest.advanceTimersByTimeAsync(10001);
    expect(query).toHaveBeenCalledWith("SET LOCAL lock_timeout = '5s'");
    expect(query).not.toHaveBeenCalledWith("SET LOCAL lock_timeout = '2s'");
    late.resolve('OK');
    await expect(result).resolves.toBe('OK');
    expect(f.runner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('개별 검수도 취소가 확인되지 않은 충돌은 재시도 없이 연결을 폐기한다', async () => {
    const f = fixture();
    f.runner.rollbackTransaction.mockRejectedValue(new Error('검증용 취소 실패'));
    const conflict = new QueryFailedError('UPDATE', [], Object.assign(new Error('충돌'), { code: '40001' }));
    await expect(runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => {
      markWriteStarted();
      throw conflict;
    })).rejects.toBe(conflict);
    expect(f.createQueryRunner).toHaveBeenCalledTimes(1);
    expect(f.runner.release).not.toHaveBeenCalled();
    expect(f.runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
  });

  it('COMMIT에서 DB가 반환한 직렬화 실패는 롤백 확인 후 한 번만 재시도한다', async () => {
    const first = fixture(); const second = fixture();
    first.runner.commitTransaction.mockRejectedValue(new QueryFailedError('COMMIT', [], Object.assign(new Error('serialization'), { code: '40001' })));
    first.createQueryRunner.mockReturnValueOnce(first.runner).mockReturnValueOnce(second.runner);
    const result = await runAdminWriteTransaction(first.source, async ({ markWriteStarted }) => { markWriteStarted(); return 'ok'; }, { batch: true });
    expect(result).toBe('ok');
    expect(first.runner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(first.createQueryRunner).toHaveBeenCalledTimes(2);
    expect(second.runner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(['reject', 'hang'])('COMMIT 성공 뒤 반환 %s는 5초 이내 정리하고 성공을 유지한다', async (failure) => {
    const f = fixture();
    if (failure === 'reject') f.runner.release.mockRejectedValue(new Error('private release'));
    else f.runner.release.mockReturnValue(new Promise(() => {}));
    const result = runAdminWriteTransaction(f.source, async ({ markWriteStarted }) => { markWriteStarted(); return 'ok'; }, { batch: true });
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toBe('ok');
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(f.runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain('private');
  });

  it('연결 폐기 응답도 지연되면 5초에 종료하며 로그 실패가 정리를 막지 않는다', async () => {
    const f = fixture();
    f.runner.release.mockRejectedValue(new Error('private release'));
    f.runner.releasePostgresConnection.mockReturnValue(new Promise(() => {}));
    (Logger.prototype.error as jest.Mock).mockImplementation(() => { throw new Error('private log'); });
    const result = runAdminWriteTransaction(f.source, async () => 'ok', { batch: true });
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toBe('ok');
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
  });
});
