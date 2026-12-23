import { DataSource } from 'typeorm';
import { Logger } from '@nestjs/common';
import { parseEnvironment } from '../../../src/common/environment';
import type { IngestionRun } from '../../../src/modules/ingestion/entities/ingestion-run.entity';
import { IngestionRunRepository } from '../../../src/modules/ingestion/repositories/ingestion-run.repository';
import { IngestionRunsService, IngestionRunRecoveryError } from '../../../src/modules/ingestion/services/ingestion-runs.service';
import { IngestionLockService } from '../../../src/modules/ingestion/connection/ingestion-lock.service';
import { IngestionLogService } from '../../../src/modules/ingestion/services/ingestion-log.service';

/** 응답 무한 대기와 늦은 완료가 수집 상태 확인 결과를 바꾸지 못하는지 가상 시간으로 검증 */
describe('수집 실행 기록 정리의 대기 상한', () => {
  const environment = parseEnvironment({ DATABASE_URL: 'postgresql://unit@localhost/test' });
  beforeEach(() => { jest.useFakeTimers(); jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  /** 첫 실행 기록 정리 연결과 장애 후 읽기 연결을 분리한 테스트 준비 */
  function fixture() {
    const source = new DataSource({ type: 'postgres' });
    const connections = [0, 1].map(() => {
      const runner = source.createQueryRunner();
      const destroy = jest.fn();
      const end = jest.fn(async () => {});
      const client = { connection: { stream: { destroy } }, end };
      const connect = jest.spyOn(runner, 'connect').mockResolvedValue(client);
      const query = jest.spyOn(runner, 'query').mockImplementation(async (sql) => {
        if (sql.includes('pg_try_advisory_lock')) return [{ acquired: true }];
        if (sql.includes('pg_stat_activity')) return [{ pid: 42, backendStart: '2026-11-23 00:00:00.123456+00' }];
        if (sql.includes('pg_advisory_unlock')) return [{ released: true }];
        return [];
      });
      const release = jest.spyOn(runner, 'release').mockResolvedValue();
      const discard = jest.fn(async () => {});
      Object.assign(runner, { releasePostgresConnection: discard });
      return { runner, client, connect, query, release, discard, destroy, end };
    });
    jest.spyOn(source, 'createQueryRunner').mockReturnValueOnce(connections[0].runner).mockReturnValueOnce(connections[1].runner);
    const runs = new IngestionRunRepository();
    const record = { id: 'known-run', status: 'RUNNING', commitOutcome: 'UNKNOWN' } as IngestionRun;
    const latest = jest.spyOn(runs, 'findLatest').mockResolvedValue(record);
    const candidates = jest.spyOn(runs, 'lockForRecovery').mockResolvedValue([]);
    const mark = jest.spyOn(runs, 'markInterrupted').mockResolvedValue();
    const service = new IngestionRunsService(runs, new IngestionLogService(environment), new IngestionLockService(source));
    return { service, connections, latest, candidates, mark, record };
  }

  it.each(['CONNECT', 'LOCK', 'COMMIT', 'UNLOCK', 'RELEASE'] as const)(
    '%s 무응답 후 새 연결에서 확인 불가로 반환하고 늦은 응답을 차단한다', async (stage) => {
      const f = fixture();
      const first = f.connections[0];
      let resume!: (value: unknown) => void;
      const pending = new Promise<any>((resolve) => { resume = resolve; });
      if (stage === 'CONNECT') first.connect.mockReturnValueOnce(pending);
      if (stage === 'RELEASE') first.release.mockReturnValueOnce(pending);
      if (stage === 'LOCK' || stage === 'COMMIT' || stage === 'UNLOCK') {
        const query = first.query.getMockImplementation()!;
        first.query.mockImplementation((sql, ...args) => {
          if ((stage === 'LOCK' && sql.includes('pg_try_advisory_lock'))
            || (stage === 'COMMIT' && sql === 'COMMIT')
            || (stage === 'UNLOCK' && sql.includes('pg_advisory_unlock'))) return pending;
          return query(sql, ...args);
        });
      }
      const operation = f.service.recover();
      const limit = stage === 'LOCK' || stage === 'COMMIT' ? 30000 : 5000;
      let settled = false;
      void operation.then(() => { settled = true; });
      await jest.advanceTimersByTimeAsync(limit - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const state = await operation;
      expect(state).toEqual({ isRunning: null, activityWarning: 'STATE_UNVERIFIED', currentRun: null, lastRun: f.record });
      expect(Logger.prototype.warn).toHaveBeenCalledWith('수집 상태 확인 실패: RUN_STATE / OPERATION_TIMEOUT');
      const count = first.query.mock.calls.length;
      resume(stage === 'CONNECT' ? first.client : [{ acquired: true, released: true }]);
      await jest.advanceTimersByTimeAsync(0);
      expect(first.query.mock.calls).toHaveLength(count);
      expect(first.discard).toHaveBeenCalledTimes(1);
      expect(first.destroy).toHaveBeenCalledTimes(1);
      expect(f.mark).not.toHaveBeenCalled();
      if (stage !== 'RELEASE') expect(first.release).not.toHaveBeenCalled();
      expect(f.connections[1].release).toHaveBeenCalledTimes(1);
    },
  );

  it('불량 소켓 직접 종료가 실패해도 드라이버 종료와 풀 제거를 시도한다', async () => {
    const f = fixture();
    f.connections[0].query.mockRejectedValueOnce(new Error('비공개 DB 오류'));
    f.connections[0].destroy.mockImplementationOnce(() => { throw new Error('종료 실패'); });
    await expect(f.service.recover()).resolves.toMatchObject({ isRunning: null });
    expect(f.connections[0].end).toHaveBeenCalledTimes(1);
    expect(f.connections[0].discard).toHaveBeenCalledTimes(1);
  });

  it('잠금 획득 응답 형식이 잘못되면 대기 상태로 처리하지 않는다', async () => {
    const f = fixture();
    f.connections[0].query.mockResolvedValueOnce([{ acquired: 'false' }]);
    await expect(f.service.recover()).resolves.toMatchObject({ isRunning: null, activityWarning: 'STATE_UNVERIFIED' });
    expect(f.candidates).not.toHaveBeenCalled();
    expect(f.connections[0].discard).toHaveBeenCalledTimes(1);
  });

  it('실행 기록 정리와 별도 읽기 연결 모두 실패하면 안전한 503 오류만 전달한다', async () => {
    const f = fixture();
    for (const connection of f.connections) connection.connect.mockRejectedValueOnce(new Error('password=private'));
    const error = await f.service.recover().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(IngestionRunRecoveryError);
    expect((error as IngestionRunRecoveryError).getStatus()).toBe(503);
    expect(JSON.stringify(error)).not.toContain('private');
    expect(f.latest).not.toHaveBeenCalled();
  });
});
