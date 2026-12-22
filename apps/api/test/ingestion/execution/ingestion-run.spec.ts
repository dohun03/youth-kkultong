import { PolicyCollectorService } from '../../../src/modules/ingestion/services/policy-collector.service';
import { RegionRepository } from '../../../src/modules/meta/repositories/region.repository';
import { IngestionRunsService } from '../../../src/modules/ingestion/services/ingestion-runs.service';
import { IngestionRunRepository } from '../../../src/modules/ingestion/repositories/ingestion-run.repository';
import { Logger } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import { parseEnvironment } from '../../../src/common/environment';
import { IngestionLockService } from '../../../src/modules/ingestion/connection/ingestion-lock.service';
import { describeFailure, IngestionLogService } from '../../../src/modules/ingestion/services/ingestion-log.service';
import type { IngestionLogEntry } from '../../../src/modules/ingestion/services/ingestion-log.service';
import { Gov24Client } from '../../../src/modules/ingestion/sources/gov24/gov24.client';
import { IngestionService } from '../../../src/modules/ingestion/services/ingestion.service';
import { YouthCenterCollectionValidationError } from '../../../src/modules/ingestion/sources/youth-center/youth-center-page.validation';
import { YouthCenterClient } from '../../../src/modules/ingestion/sources/youth-center/youth-center.client';
import { PolicyCollectionCommitError, PolicyCollectionWriteService } from '../../../src/modules/policies/services/collection/policy-collection-write.service';
import { createCollectionWriter, clearPolicyTables, seedMigratedPolicies } from '../../helpers/policy-collection';
import { PolicyRepository } from '../../../src/modules/policies/repositories/policy.repository';

describe('수집 실행의 결과 기록과 공통 정리', () => {
  const environment = parseEnvironment({
    DATABASE_URL: 'postgresql://tester:unit-db-secret@db/test', YOUTH_CENTER_API_KEY: 'unit-api-secret',
    YOUTH_CENTER_REQUEST_DELAY_MS: '0', YOUTH_CENTER_MAX_ATTEMPTS: '1',
  });
  let runner: QueryRunner;
  let service: IngestionService;
  let repository: IngestionRunRepository;
  let youthCenterClient: YouthCenterClient;
  let writer: PolicyCollectionWriteService;
  let log: IngestionLogService;
  let records: IngestionLogEntry[];
  let order: string[];
  let destroy: jest.Mock;
  let discard: jest.Mock;
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    records = [];
    order = [];
    destroy = jest.fn();
    discard = jest.fn(async () => { order.push('DISCARD'); });
    runner = {
      isReleased: false, isTransactionActive: false,
      connect: jest.fn().mockResolvedValue({ connection: { stream: { destroy } } }),
      releasePostgresConnection: discard,
      rollbackTransaction: jest.fn(async () => {}),
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return [{ acquired: true }];
        if (sql.includes('pg_stat_activity')) return [{ pid: 1, backendStart: '2026-11-23 00:00:00+00' }];
        if (sql.includes('clock_timestamp')) return [{ collectedAt: new Date() }];
        order.push('UNLOCK');
        return [{ released: true }];
      }),
      release: jest.fn(async () => { order.push('RELEASE'); }),
    } as unknown as QueryRunner;
    const source = new DataSource({ type: 'postgres' });
    jest.spyOn(source, 'createQueryRunner').mockReturnValue(runner);
    writer = createCollectionWriter(environment, new PolicyRepository());
    jest.spyOn(writer, 'runCollectionTransaction').mockImplementation(async (_runner, { onSaveAttempt }) => {
      await onSaveAttempt?.(1);
      return { counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
        reviewCreatedCount: 1, reviewSupersededCount: 0 };
    });
    log = new IngestionLogService(environment);
    jest.spyOn(log, 'write').mockImplementation(async (entry) => {
      records.push(structuredClone(entry));
      order.push(entry.event);
    });
    const lock = new IngestionLockService(source);
    repository = new IngestionRunRepository();
    jest.spyOn(repository, 'createAccepted').mockResolvedValue({ id: 'unit-run' } as never);
    for (const method of ['markRunning', 'updateStage', 'markCommitUnknown', 'markNotCommitted'] as const) {
      jest.spyOn(repository, method).mockResolvedValue();
    }
    const runs = new IngestionRunsService(repository, log, lock);
    jest.spyOn(runs, 'recoverWhileLocked').mockResolvedValue({ source: 'youthcenter', pid: 1, backendStart: '2026-11-23 00:00:00+00' });
    // 종료 서비스의 DB 경계는 별도 단위 및 통합 테스트에서 검증. 이 테스트는 전달 내용과 정리 순서 확인
    jest.spyOn(runs, 'finish').mockImplementation(async (entry, _owner, connection, errors) => {
      await connection.close(errors);
      const failures = errors.flatMap((error) => describeFailure(error, entry.stage));
      await log.write({ ...entry, event: 'RUN_FINISHED', status: failures.length ? 'FAILED' : 'SUCCESS',
        stage: failures[0]?.stage ?? 'COMPLETE', failures });
    });
    jest.spyOn(RegionRepository.prototype, 'findActive').mockResolvedValue([]);
    youthCenterClient = new YouthCenterClient(environment);
    service = new IngestionService(
      new PolicyCollectorService(youthCenterClient, new Gov24Client(environment), new RegionRepository()),
      lock, writer, log, runs, repository,
    );
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      resultCode: 200, resultMessage: '성공', result: {
        pagging: { totCount: 1, pageNum: 1, pageSize: 50 }, youthPolicyList: [{ plcyNo: 'p1', plcyNm: '검증 정책' }],
      },
    }));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('저장 결과를 잠금 해제 전에 기록하고 정리 이후 최종 성공을 기록한다', async () => {
    const startedAt = Date.now();
    await expect(service.importPolicies()).resolves.toEqual({ status: 'COMPLETED', value: {
      counts: { NEW: 1, CHANGED: 0, UNCHANGED: 0, MISSING: 0 },
      reviewCreatedCount: 1, reviewSupersededCount: 0,
    } });
    expect(order).toEqual(['RUN_STARTED', 'PAGE_ATTEMPT', 'SAVE_ATTEMPT', 'WORK_FINISHED', 'UNLOCK', 'RELEASE', 'RUN_FINISHED']);
    expect(records.at(-1)).toMatchObject({ stage: 'COMPLETE', status: 'SUCCESS', saved: true, saveAttempts: 1, counts: { NEW: 1 } });
    expect(new Set(records.map((record) => record.runId)).size).toBe(1);
    const [connection, input] = jest.mocked(writer.runCollectionTransaction).mock.calls[0];
    const { source, policies: values, collectedAt } = input;
    expect(input.saveRunResult).toEqual(expect.any(Function));
    expect(connection).toBe(runner);
    expect(source).toBe('youthcenter');
    expect(values).toHaveLength(1);
    expect(collectedAt.getTime()).toBeGreaterThanOrEqual(startedAt);
    expect(collectedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(records.at(-1)).toMatchObject({ commitOutcome: 'COMMITTED', reviewCreatedCount: 1,
      reviewSupersededCount: 0, missingCount: 0 });
  });

  it('수집과 변환 시작을 각각 기록하고 전체 원본에 지역표 한 번만 조회한다', async () => {
    jest.mocked(repository.updateStage).mockImplementation(async (_manager, _id, _owner, stage) => {
      order.push(stage);
    });
    jest.mocked(RegionRepository.prototype.findActive).mockImplementation(async () => {
      order.push('REGIONS');
      return [];
    });
    fetchMock.mockResolvedValueOnce(Response.json({
      resultCode: 200, resultMessage: '성공', result: {
        pagging: { totCount: 2, pageNum: 1, pageSize: 50 },
        youthPolicyList: [{ plcyNo: 'p1', plcyNm: '첫 정책' }, { plcyNo: 'p2', plcyNm: '둘째 정책' }],
      },
    }));
    await service.importPolicies();
    expect(order).toEqual([
      'RUN_STARTED', 'API', 'PAGE_ATTEMPT', 'TRANSFORMATION', 'REGIONS', 'SAVE_ATTEMPT',
      'WORK_FINISHED', 'UNLOCK', 'RELEASE', 'RUN_FINISHED',
    ]);
    const [, input] = jest.mocked(writer.runCollectionTransaction).mock.calls[0];
    expect(input.policies.map(({ externalId }) => externalId)).toEqual(['p1', 'p2']);
  });

  it('변환 단계 기록이 실패하면 지역표 조회와 저장을 시작하지 않고 연결을 반환한다', async () => {
    jest.mocked(repository.updateStage).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('기록 실패'));
    await expect(service.importPolicies()).rejects.toMatchObject({ stage: 'RUN_STATE', reason: 'RECORD_WRITE_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(RegionRepository.prototype.findActive).not.toHaveBeenCalled();
    expect(writer.runCollectionTransaction).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('COMMIT 결과 불명은 실패 건수 0 대신 NULL로 기록하고 정리를 계속한다', async () => {
    const error = new PolicyCollectionCommitError(new Error('비밀 DB 응답'));
    jest.mocked(writer.runCollectionTransaction).mockRejectedValueOnce(error);
    await expect(service.importPolicies()).rejects.toBe(error);
    expect(records.at(-1)).toMatchObject({ saved: null, commitOutcome: 'UNKNOWN', counts: null,
      missingCount: null, reviewCreatedCount: null, reviewSupersededCount: null,
      failures: [{ stage: 'DATABASE', reason: 'COMMIT_OUTCOME_UNKNOWN' }] });
    expect(runner.release).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(records)).not.toContain('비밀 DB 응답');
  });

  it('이미 실행 중이면 API·저장을 호출하지 않고 중복 결과만 기록한다', async () => {
    jest.mocked(runner.query).mockResolvedValueOnce([{ acquired: false }]);
    await expect(service.importPolicies()).resolves.toEqual({ status: 'ALREADY_RUNNING' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writer.runCollectionTransaction).not.toHaveBeenCalled();
    expect(records.at(-1)).toMatchObject({ status: 'ALREADY_RUNNING', saved: false, saveAttempts: 0 });
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['API', () => Response.json({}, { status: 503 })],
    ['PAGE_VALIDATION', () => Response.json({ resultCode: 200, resultMessage: '성공', result: {} })],
    ['TRANSFORMATION', () => Response.json({
      resultCode: 200, resultMessage: '성공', result: {
        pagging: { totCount: 1, pageNum: 1, pageSize: 50 }, youthPolicyList: [{ plcyNo: 'p1', plcyNm: '검증', sprtTrgtMinAge: '잘못된 나이' }],
      },
    })],
  ] as const)('%s 오류 후 실패 단계와 원인을 기록하고 잠금·연결을 정리한다', async (stage, response) => {
    fetchMock.mockResolvedValueOnce(response());
    await expect(service.importPolicies()).rejects.toBeInstanceOf(Error);
    expect(records.at(-1)).toMatchObject({ status: 'FAILED', saved: false, failures: [expect.objectContaining({ stage })] });
    expect(writer.runCollectionTransaction).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(order.indexOf('WORK_FINISHED')).toBeLessThan(order.indexOf('UNLOCK'));
  });

  it('전체 검증 오류를 기록하고 부분 결과를 저장하지 않는다', async () => {
    jest.spyOn(youthCenterClient, 'collectPolicies').mockRejectedValueOnce(new YouthCenterCollectionValidationError('TOTAL_COUNT_MISMATCH', { expected: 2, actual: 1 }));
    await expect(service.importPolicies()).rejects.toBeInstanceOf(YouthCenterCollectionValidationError);
    expect(records.at(-1)?.failures).toMatchObject([{ stage: 'COLLECTION_VALIDATION', reason: 'TOTAL_COUNT_MISMATCH' }]);
    expect(writer.runCollectionTransaction).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('해시 오류도 정책 ID·필드만 기록하고 원본은 기록하지 않는다', async () => {
    jest.spyOn(youthCenterClient, 'collectPolicies').mockResolvedValueOnce([{ plcyNo: 'p1', plcyNm: '검증', extra: undefined }]);
    await expect(service.importPolicies()).rejects.toBeInstanceOf(Error);
    expect(records.at(-1)?.failures).toMatchObject([{ stage: 'HASH', reason: 'INVALID_JSON_VALUE', policyId: 'p1' }]);
    expect(writer.runCollectionTransaction).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('DB 오류는 SQL·원본 메시지 대신 SQLSTATE만 기록한다', async () => {
    const error = new QueryFailedError('SQL-unit-api-secret', ['private-value'], Object.assign(new Error('unit-db-secret'), { code: '23505' }));
    jest.mocked(writer.runCollectionTransaction).mockRejectedValueOnce(error);
    await expect(service.importPolicies()).rejects.toBe(error);
    expect(records.at(-1)?.failures).toEqual([{ stage: 'DATABASE', reason: 'QUERY_FAILED', code: '23505' }]);
    expect(JSON.stringify(records)).not.toMatch(/unit-api-secret|unit-db-secret|private-value|SQL-unit/);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('작업 오류와 잠금 해제 오류를 최종 기록에 함께 남긴다', async () => {
    jest.mocked(writer.runCollectionTransaction).mockRejectedValueOnce(new Error('비밀 오류 메시지'));
    const query = jest.mocked(runner.query).getMockImplementation()!;
    jest.mocked(runner.query).mockImplementation((sql, ...args) => sql.includes('pg_advisory_unlock') ? Promise.reject(new Error('DB 접속 정보')) : query(sql, ...args));
    await expect(service.importPolicies()).rejects.toBeInstanceOf(AggregateError);
    expect(records.at(-1)?.failures).toEqual([
      { stage: 'DATABASE', reason: 'UNEXPECTED_ERROR' }, { stage: 'LOCK_RELEASE', reason: 'UNLOCK_FAILED' },
    ]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(runner.release).not.toHaveBeenCalled();
  });

  it.each(['RUN_STARTED', 'PAGE_ATTEMPT', 'SAVE_ATTEMPT', 'WORK_FINISHED', 'RUN_FINISHED'])(
    '%s 파일 기록이 실패해도 처음부터 끝까지 수집을 한 번 수행한다', async (event) => {
      const fs = require('node:fs/promises') as typeof import('node:fs/promises');
      jest.spyOn(fs, 'mkdir').mockRejectedValue(new Error('기록 경로 오류'));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const record = jest.mocked(log.write).getMockImplementation()!;
      const failedFile = new IngestionLogService(environment);
      jest.mocked(log.write).mockImplementation(async (entry) => {
        if (entry.event === event) await failedFile.write(entry);
        await record(entry);
      });
      await expect(service.importPolicies()).resolves.toMatchObject({ status: 'COMPLETED' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('FILE_LOG_FAILED'));
      expect(records.at(-1)).toMatchObject({ status: 'SUCCESS', saved: true, failures: [] });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(writer.runCollectionTransaction).toHaveBeenCalledTimes(1);
      expect(runner.release).toHaveBeenCalledTimes(1);
    },
  );
});
