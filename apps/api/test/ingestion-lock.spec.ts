import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import { IngestionLockError, IngestionLockService, YOUTH_CENTER_INGESTION_LOCK_KEY } from '../src/modules/ingestion/services/ingestion-lock.service';

/** DB 모의 응답으로 잠금 경계·작업 건너뛰기·모든 자원 정리 경로를 검증한다. */
describe('수집 중복 실행 잠금', () => {
  let service: IngestionLockService;
  let runner: QueryRunner;
  let query: jest.SpiedFunction<QueryRunner['query']>;
  let release: jest.SpiedFunction<QueryRunner['release']>;
  let connect: jest.SpiedFunction<QueryRunner['connect']>;
  let end: jest.Mock<Promise<void>, []>;
  let destroy: jest.Mock;
  let discard: jest.Mock;
  let log: jest.SpiedFunction<Logger['log']>;

  beforeEach(() => {
    const dataSource = new DataSource({ type: 'postgres', url: 'postgresql://unit@localhost/test', entities: [] });
    runner = dataSource.createQueryRunner();
    jest.spyOn(dataSource, 'createQueryRunner').mockReturnValue(runner);
    end = jest.fn(async () => {});
    destroy = jest.fn();
    discard = jest.fn(async () => {});
    Object.assign(runner, { releasePostgresConnection: discard });
    connect = jest.spyOn(runner, 'connect').mockResolvedValue({ end, connection: { stream: { destroy } } });
    query = jest.spyOn(runner, 'query').mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ released: true }]);
    release = jest.spyOn(runner, 'release').mockResolvedValue();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    service = new IngestionLockService(dataSource);
  });

  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('잠금→작업→잠금 반환 확인→연결 반환 순서로 실행한다', async () => {
    const startTransaction = jest.spyOn(runner, 'startTransaction');
    const work = jest.fn(async (received: QueryRunner) => {
      expect(received).toBe(runner);
      expect(received.manager).toBe(runner.manager);
      expect(received.isTransactionActive).toBe(false);
      return ['정책'];
    });
    await expect(service.runWithLock(work)).resolves.toEqual({ status: 'COMPLETED', value: ['정책'] });
    expect(query).toHaveBeenNthCalledWith(1, 'SELECT pg_try_advisory_lock($1::bigint) AS acquired', [YOUTH_CENTER_INGESTION_LOCK_KEY]);
    expect(query).toHaveBeenNthCalledWith(2, 'SELECT pg_advisory_unlock($1::bigint) AS released', [YOUTH_CENTER_INGESTION_LOCK_KEY]);
    expect(connect.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[0]);
    expect(query.mock.invocationCallOrder[0]).toBeLessThan(work.mock.invocationCallOrder[0]);
    expect(work.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[1]);
    expect(query.mock.invocationCallOrder[1]).toBeLessThan(release.mock.invocationCallOrder[0]);
    expect(startTransaction).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('작업이 끝날 때까지 연결과 잠금을 유지한다', async () => {
    let finish!: () => void;
    let started!: () => void;
    const pendingWork = new Promise<void>((resolve) => { finish = resolve; });
    const workStarted = new Promise<void>((resolve) => { started = resolve; });
    const result = service.runWithLock(async () => { started(); await pendingWork; return 1; });
    try {
      await workStarted;
      expect(query).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    await expect(result).resolves.toEqual({ status: 'COMPLETED', value: 1 });
  });

  it('이미 잠긴 경우 작업·잠금 해제를 실행하지 않고 중복 로그와 결과만 남긴다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: false }]);
    const work = jest.fn();
    await expect(service.runWithLock(work)).resolves.toEqual({ status: 'ALREADY_RUNNING' });
    expect(work).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('이미 실행 중'));
    expect(release).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('작업 오류는 원래 객체를 유지하고 잠금·연결을 정리한다', async () => {
    const error = new Error('수집 오류');
    await expect(service.runWithLock(async () => { throw error; })).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('완료되지 않은 트랜잭션을 롤백하고 성공으로 처리하지 않는다', async () => {
    const rollback = jest.spyOn(runner, 'rollbackTransaction').mockImplementation(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: false, configurable: true });
    });
    await expect(service.runWithLock(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
      return 1;
    })).rejects.toMatchObject({ reason: 'TRANSACTION_NOT_FINISHED' });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(rollback.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[1]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('작업 실패 시 남은 트랜잭션을 롤백하고 원래 오류를 보존한다', async () => {
    const failure = new Error('작업 오류');
    jest.spyOn(runner, 'rollbackTransaction').mockImplementation(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: false, configurable: true });
    });
    await expect(service.runWithLock(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
      throw failure;
    })).rejects.toBe(failure);
    expect(destroy).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('롤백이 실패하면 후속 SQL 없이 소켓 종료와 풀 제거를 시도한다', async () => {
    jest.spyOn(runner, 'rollbackTransaction').mockRejectedValueOnce(new Error('롤백 오류'));
    const failure = new Error('작업 오류');
    const error = await service.runWithLock(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
      throw failure;
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([failure, expect.objectContaining({ reason: 'ROLLBACK_FAILED' })]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('연결 실패는 안전한 오류로 바꾸고 반환을 시도한다', async () => {
    connect.mockRejectedValueOnce(new Error('비밀 접속 정보'));
    const work = jest.fn();
    await expect(service.runWithLock(work)).rejects.toMatchObject({ stage: 'LOCK', reason: 'CONNECT_FAILED' });
    expect(work).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([{ rows: [] }, { rows: [{ acquired: null }] }, { rows: [{ acquired: 'true' }] }])('획득 결과를 검증할 수 없으면 연결을 종료하고 작업을 시작하지 않는다: $rows', async ({ rows }) => {
    query.mockReset().mockResolvedValueOnce(rows);
    const work = jest.fn();
    await expect(service.runWithLock(work)).rejects.toMatchObject({ stage: 'LOCK', reason: 'ACQUIRE_FAILED' });
    expect(work).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('획득 쿼리 실패는 재시도하지 않고 세션 종료 후 연결을 반환한다', async () => {
    query.mockReset().mockRejectedValueOnce(new Error('DB 오류'));
    const work = jest.fn();
    await expect(service.runWithLock(work)).rejects.toMatchObject({ stage: 'LOCK', reason: 'ACQUIRE_FAILED' });
    expect(work).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('잠금 해제 실패는 성공 처리하지 않고 세션 종료 후 반환한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockRejectedValueOnce(new Error('해제 오류'));
    await expect(service.runWithLock(async () => 1)).rejects.toMatchObject({ stage: 'LOCK_RELEASE', reason: 'UNLOCK_FAILED' });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(destroy.mock.invocationCallOrder[0]).toBeLessThan(discard.mock.invocationCallOrder[0]);
  });

  it('잠금 반환 결과가 false여도 실패로 처리하고 세션을 종료한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ released: false }]);
    await expect(service.runWithLock(async () => 1)).rejects.toMatchObject({ reason: 'UNLOCK_FAILED' });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('소켓 종료 실패 시 드라이버 종료와 오류를 지정한 풀 제거를 계속 시도한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockRejectedValueOnce(new Error('해제 오류'));
    destroy.mockImplementationOnce(() => { throw new Error('소켓 종료 오류'); });
    const error = await service.runWithLock(async () => 1).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toMatchObject([{ reason: 'UNLOCK_FAILED' }, { reason: 'CONNECTION_CLOSE_FAILED' }]);
    expect(end).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('연결 반환 실패도 세션 종료를 시도하고 오류로 전달한다', async () => {
    release.mockRejectedValueOnce(new Error('반환 오류'));
    await expect(service.runWithLock(async () => 1)).rejects.toMatchObject({ reason: 'CONNECTION_RELEASE_FAILED' });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('작업과 정리 오류가 함께 나도 원래 수집 오류를 잃지 않는다', async () => {
    const workError = new Error('수집 오류');
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockRejectedValueOnce(new Error('해제 오류'));
    const error = await service.runWithLock(async () => { throw workError; }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[0]).toBe(workError);
    expect((error as AggregateError).errors[1]).toMatchObject({ reason: 'UNLOCK_FAILED' });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('중복 로그 기록이 실패해도 연결을 반환한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: false }]);
    const logError = new Error('로그 오류');
    log.mockImplementationOnce(() => { throw logError; });
    await expect(service.runWithLock(jest.fn())).rejects.toBe(logError);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('잠금 오류에 원본 DB 오류·접속 정보·cause를 포함하지 않는다', async () => {
    query.mockReset().mockRejectedValueOnce(new Error('postgresql://unit:lock-unit-secret@db/test'));
    const error = await service.runWithLock(jest.fn()).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(IngestionLockError);
    expect(String(error) + JSON.stringify(error) + (error as Error).stack).not.toMatch(/lock-unit-secret|postgresql:\/\//);
    expect(error).not.toHaveProperty('cause');
  });

  it('소유 시각의 마이크로초를 유지하고 접수, 작업, 종료 기록 안의 정리를 순서대로 실행한다', async () => {
    const owner = { pid: 123, backendStart: '2026-11-22 10:00:00.123456+09' };
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([owner])
      .mockResolvedValueOnce([{ released: true }]);
    const order: string[] = [];
    await expect(service.runWithLock(async () => { order.push('WORK'); return 1; }, {
      onAcquired: async (received, session) => {
        expect(received).toBe(runner);
        expect(session).toEqual(owner);
        order.push('ACCEPT');
      },
      finish: async (cleanup, errors) => {
        order.push('ROW_LOCK');
        expect(release).not.toHaveBeenCalled();
        await cleanup();
        await cleanup();
        expect(errors).toEqual([]);
        expect(release).toHaveBeenCalledTimes(1);
        order.push('FINAL_RECORD');
      },
    })).resolves.toEqual({ status: 'COMPLETED', value: 1 });
    expect(order).toEqual(['ACCEPT', 'WORK', 'ROW_LOCK', 'FINAL_RECORD']);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each([{ rows: [] }, { rows: [{ pid: 0, backendStart: '2026-11-22' }] }, { rows: [{ pid: 1, backendStart: new Date() }] }])(
    '소유 세션을 확인하지 못하면 접수와 외부 작업을 시작하지 않는다: $rows', async ({ rows }) => {
      query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([{ released: true }]);
      const onAcquired = jest.fn();
      const work = jest.fn();
      await expect(service.runWithLock(work, { onAcquired })).rejects.toMatchObject({ reason: 'ACQUIRE_FAILED' });
      expect(onAcquired).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it('중복 실행에는 접수와 종료 연결점을 호출하지 않는다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: false }]);
    const onAcquired = jest.fn();
    const finish = jest.fn();
    await expect(service.runWithLock(jest.fn(), { onAcquired, finish })).resolves.toEqual({ status: 'ALREADY_RUNNING' });
    expect(onAcquired).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it('접수 기록 실패 시 수집을 시작하지 않고 종료 연결점에서도 원래 오류를 확인한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValueOnce([{ pid: 123, backendStart: '2026-11-22 10:00:00.123456+09' }])
      .mockResolvedValueOnce([{ released: true }]);
    const failure = new Error('접수 실패');
    const work = jest.fn();
    const finish = jest.fn(async (cleanup: () => Promise<void>, errors: readonly unknown[]) => {
      expect(errors).toEqual([failure]);
      await cleanup();
    });
    await expect(service.runWithLock(work, {
      onAcquired: async () => { throw failure; }, finish,
    })).rejects.toBe(failure);
    expect(work).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('종료 행 잠금을 얻지 못해도 원래 연결을 정리하고 오류를 보존한다', async () => {
    const failure = new Error('종료 기록 실패');
    await expect(service.runWithLock(async () => 1, {
      finish: async () => { throw failure; },
    })).rejects.toBe(failure);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('정리 오류도 종료 연결점에 누적하고 연결점을 빠져나온 뒤 전달한다', async () => {
    query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockRejectedValueOnce(new Error('해제 실패'));
    await expect(service.runWithLock(async () => 1, {
      finish: async (cleanup, errors) => {
        await cleanup();
        expect(errors).toMatchObject([{ reason: 'UNLOCK_FAILED' }]);
      },
    })).rejects.toMatchObject({ reason: 'UNLOCK_FAILED' });
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('5초 뒤 늦게 얻은 연결은 폐기하고 수집이나 정상 풀 반환을 시작하지 않는다', async () => {
    jest.useFakeTimers();
    let resolve!: (value: unknown) => void;
    connect.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const work = jest.fn();
    const outcome = service.runWithLock(work).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ stage: 'LOCK', reason: 'OPERATION_TIMEOUT' });
    expect(release).not.toHaveBeenCalled();
    resolve({ end, connection: { stream: { destroy } } });
    await jest.advanceTimersByTimeAsync(0);
    expect(work).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('잠금 획득 응답이 30초 뒤에도 없으면 폐기하고 늦은 성공 응답을 무시한다', async () => {
    jest.useFakeTimers();
    let resolve!: (value: unknown) => void;
    query.mockReset().mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const work = jest.fn();
    const outcome = service.runWithLock(work).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(30000);
    expect(await outcome).toMatchObject({ stage: 'LOCK', reason: 'OPERATION_TIMEOUT' });
    resolve([{ acquired: true }]);
    await jest.advanceTimersByTimeAsync(0);
    expect(work).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('작업의 SQL 시간 초과를 잡아도 후속 COMMIT을 차단하고 성공으로 돌리지 않는다', async () => {
    jest.useFakeTimers();
    let reject!: (error: Error) => void;
    query.mockReset().mockResolvedValueOnce([{ acquired: true }])
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const finish = jest.fn(async () => {
      // 종료 행 잠금을 기다리기 전에 원래 연결의 폐기가 끝나야 함
      expect(discard).toHaveBeenCalledTimes(1);
    });
    const outcome = service.runWithLock(async (received) => {
      await expect(received.manager.query('SELECT 1')).rejects.toMatchObject({ reason: 'OPERATION_TIMEOUT' });
      await expect(received.query('COMMIT')).rejects.toMatchObject({ reason: 'OPERATION_TIMEOUT' });
      return 1;
    }, { finish }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(30000);
    expect(await outcome).toMatchObject({ stage: 'DATABASE', reason: 'OPERATION_TIMEOUT' });
    reject(new Error('늦은 DB 오류'));
    await jest.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it.each(['ROLLBACK', 'UNLOCK', 'RELEASE', 'DISCARD', 'END'] as const)(
    '%s 무응답은 5초마다 다음 정리로 넘어가며 늦은 응답은 후속 SQL을 실행하지 않는다', async (operation) => {
      jest.useFakeTimers();
      const pending = new Promise<never>(() => {});
      if (operation === 'ROLLBACK') jest.spyOn(runner, 'rollbackTransaction').mockReturnValue(pending);
      if (operation === 'UNLOCK') query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockReturnValueOnce(pending);
      if (operation === 'RELEASE') release.mockReturnValueOnce(pending);
      if (operation === 'DISCARD' || operation === 'END') {
        query.mockReset().mockResolvedValueOnce([{ acquired: true }]).mockRejectedValueOnce(new Error('해제 실패'));
        if (operation === 'DISCARD') discard.mockReturnValueOnce(pending);
        else {
          destroy.mockImplementationOnce(() => { throw new Error('소켓 종료 실패'); });
          end.mockReturnValueOnce(pending);
        }
      }
      const outcome = service.runWithLock(async () => {
        if (operation === 'ROLLBACK') Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
      }).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(5000);
      const error = await outcome;
      const failures = error instanceof AggregateError ? error.errors : [error];
      expect(failures).toContainEqual(expect.objectContaining({ stage: 'LOCK_RELEASE', reason: 'OPERATION_TIMEOUT' }));
      expect(discard).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(operation === 'ROLLBACK' ? 1 : 2);
      expect(release).toHaveBeenCalledTimes(operation === 'RELEASE' ? 1 : 0);
      await expect(runner.query('COMMIT')).rejects.toBeInstanceOf(IngestionLockError);
    },
  );


  it('접수 COMMIT 응답이 없으면 외부 작업을 시작하지 않고 늦은 COMMIT 뒤의 SQL도 차단한다', async () => {
    jest.useFakeTimers();
    let resolve!: (value: unknown) => void;
    query.mockReset().mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValueOnce([{ pid: 123, backendStart: '2026-11-22 10:00:00.123456+09' }])
      .mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const work = jest.fn();
    const outcome = service.runWithLock(work, {
      onAcquired: async (received) => {
        await received.query('COMMIT');
        await received.query('SELECT 1');
      },
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(30000);
    expect(await outcome).toMatchObject({ stage: 'LOCK', reason: 'OPERATION_TIMEOUT' });
    resolve([]);
    await jest.advanceTimersByTimeAsync(0);
    expect(work).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(3);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('DB 호출 사이의 전체 수집 시간은 30초보다 길어도 종료하지 않는다', async () => {
    jest.useFakeTimers();
    let complete!: () => void;
    const gate = new Promise<void>((resolve) => { complete = resolve; });
    const outcome = service.runWithLock(async () => { await gate; return 1; });
    await jest.advanceTimersByTimeAsync(60000);
    expect(release).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    complete();
    await expect(outcome).resolves.toEqual({ status: 'COMPLETED', value: 1 });
  });

  it('남은 트랜잭션의 롤백이 끝난 뒤 종료 연결점을 호출하고 잠금은 정리까지 유지한다', async () => {
    jest.spyOn(runner, 'rollbackTransaction').mockImplementation(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: false, configurable: true });
    });
    await expect(service.runWithLock(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
    }, {
      finish: async (cleanup, errors) => {
        expect(runner.isTransactionActive).toBe(false);
        expect(query).toHaveBeenCalledTimes(1);
        expect(errors).toMatchObject([{ reason: 'TRANSACTION_NOT_FINISHED' }]);
        await cleanup();
      },
    })).rejects.toMatchObject({ reason: 'TRANSACTION_NOT_FINISHED' });
  });

  it('롤백 응답 뒤에도 트랜잭션이 남으면 종료 연결점 전에 폐기한다', async () => {
    jest.spyOn(runner, 'rollbackTransaction').mockResolvedValue();
    await expect(service.runWithLock(async () => {
      Object.defineProperty(runner, 'isTransactionActive', { value: true, configurable: true });
    }, {
      finish: async () => { expect(discard).toHaveBeenCalledTimes(1); },
    })).rejects.toMatchObject({ reason: 'TRANSACTION_NOT_FINISHED' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });


  it('늦게 확보한 연결의 폐기 실패는 반환한 시간 초과와 별도로 안전하게 기록한다', async () => {
    jest.useFakeTimers();
    let resolve!: (value: unknown) => void;
    connect.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    discard.mockRejectedValueOnce(new Error('postgresql://private-secret@db/test'));
    const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const outcome = service.runWithLock(jest.fn()).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ reason: 'OPERATION_TIMEOUT' });
    resolve({ end, connection: { stream: { destroy } } });
    await jest.advanceTimersByTimeAsync(0);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('LOCK_RELEASE / CONNECTION_RELEASE_FAILED'));
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private-secret');
    expect(release).not.toHaveBeenCalled();
  });

});
