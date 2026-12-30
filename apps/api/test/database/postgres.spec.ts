import { QueryFailedError, type QueryRunner } from 'typeorm';
import { discardPostgresConnection, waitForDb } from '../../src/database/postgres-connection';
import { isRetryableConflict } from '../../src/database/postgres-error';

describe('PostgreSQL 충돌 판별', () => {
  it.each([
    ['40P01', true], ['40001', true], ['55P03', false], ['23505', false],
  ] as const)('DB 오류 %s의 재시도 대상 여부를 판별한다', (code, expected) => {
    const cause = Object.assign(new Error(), { code });
    expect(isRetryableConflict(new QueryFailedError('UPDATE', [], cause))).toBe(expected);
    expect(isRetryableConflict(cause)).toBe(false);
  });
});

describe('PostgreSQL 응답 대기와 연결 폐기', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('먼저 끝난 작업의 타이머는 이후 연결을 중단시키지 않는다', async () => {
    jest.useFakeTimers();
    const onTimeout = jest.fn(() => new Error('대기 초과'));
    await expect(waitForDb(Promise.resolve('완료'), 100, onTimeout)).resolves.toBe('완료');
    await jest.advanceTimersByTimeAsync(100);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('소켓과 후속 정리가 모두 실패해도 풀에서 연결을 제거한다', async () => {
    const reason = new Error('연결 폐기');
    const cleanupError = new Error('후속 정리 실패');
    const client = { connection: { stream: { destroy() { throw new Error('소켓 종료 실패'); } } } };
    const releasePostgresConnection = jest.fn(async () => {});
    const runner = { releasePostgresConnection } as unknown as QueryRunner;

    await expect(discardPostgresConnection(runner, client, {
      reason,
      timeoutError: new Error('대기 초과'),
      onSocketError: async () => { throw cleanupError; },
    })).rejects.toBe(cleanupError);
    expect(releasePostgresConnection).toHaveBeenCalledTimes(1);
    expect(releasePostgresConnection).toHaveBeenCalledWith(reason);
  });
});
