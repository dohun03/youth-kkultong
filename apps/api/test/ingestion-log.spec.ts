import { Logger } from '@nestjs/common';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnvironment } from '../src/common/environment';
import { IngestionLogService } from '../src/modules/ingestion/services/ingestion-log.service';
import type { IngestionLogEntry } from '../src/modules/ingestion/services/ingestion-log.service';

describe('수집 전용 파일 로그', () => {
  const apiKey = 'log-api-"secret\\value';
  const environment = parseEnvironment({ DATABASE_URL: 'postgresql://tester:db%21secret@db/test', YOUTH_CENTER_API_KEY: apiKey });
  const entry: IngestionLogEntry = {
    runId: 'run-1', event: 'RUN_FINISHED', stage: 'COMPLETE', status: 'SUCCESS',
    counts: { NEW: 1, CHANGED: 2, UNCHANGED: 3 }, pageNum: 2, attempts: 1, saveAttempts: 1, saved: true,
    missingCount: 4, reviewCreatedCount: 3, reviewSupersededCount: 2, publicViewUpdatedCount: 1, commitOutcome: 'COMMITTED',
  };
  let directory: string;

  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'ingestion-log-')); });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('실행 기록을 UTF-8 JSON 한 줄씩 추가하고 파일을 소유자만 읽고 쓰게 한다', async () => {
    const target = join(directory, 'logs');
    const service = new IngestionLogService(environment, target);
    await service.write(entry);
    await service.write({ ...entry, runId: 'run-2', status: 'ALREADY_RUNNING' });
    const file = join(target, 'policies-import.jsonl');
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject(entry);
    expect(lines[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(lines[1].runId).toBe('run-2');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('원본·SQL·오류 메시지·추가 속성은 기록하지 않는다', async () => {
    const service = new IngestionLogService(environment, directory);
    const unsafe = { ...entry, rawJson: { apiKey }, query: 'SELECT private_data', message: 'private-message', cause: environment.DATABASE_URL };
    await service.write(unsafe);
    const record = JSON.parse(await readFile(join(directory, 'policies-import.jsonl'), 'utf8'));
    for (const key of ['rawJson', 'query', 'message', 'cause']) expect(record).not.toHaveProperty(key);
  });

  it('확정 결과 불명의 NULL 건수와 저장 상태를 파일과 대체 로그에 보존한다', async () => {
    const unknown: IngestionLogEntry = { ...entry, status: 'FAILED', saved: null, counts: null,
      missingCount: null, reviewCreatedCount: null, reviewSupersededCount: null, publicViewUpdatedCount: null,
      commitOutcome: 'UNKNOWN' };
    await new IngestionLogService(environment, directory).write(unknown);
    expect(JSON.parse(await readFile(join(directory, 'policies-import.jsonl'), 'utf8'))).toMatchObject(unknown);
    const blocked = join(directory, 'blocked');
    await writeFile(blocked, '폴더 대신 파일');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await new IngestionLogService(environment, blocked).write(unknown);
    expect(JSON.parse(String(warn.mock.calls[0][0]).slice('FILE_LOG_FAILED '.length))).toMatchObject(unknown);
  });

  it('정책 ID·필드에 섞인 인증키와 인코딩 전후 DB 비밀번호도 제거한다', async () => {
    const service = new IngestionLogService(environment, directory);
    await service.write({ ...entry, failures: [{
      stage: 'HASH', reason: 'INVALID_JSON_VALUE', policyId: apiKey,
      fields: [apiKey, environment.DATABASE_URL, 'db%21secret', 'db!secret'],
    }] });
    const record = JSON.parse(await readFile(join(directory, 'policies-import.jsonl'), 'utf8'));
    expect(record.failures[0].policyId).toBe('[REDACTED]');
    expect(record.failures[0].fields).toEqual(Array(4).fill('[REDACTED]'));
  });

  it('파일 경로에 쓸 수 없으면 같은 안전한 기록을 기본 로그에 남긴다', async () => {
    const blocked = join(directory, 'blocked');
    await writeFile(blocked, '폴더 대신 파일');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await new IngestionLogService(environment, blocked).write(entry);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('FILE_LOG_FAILED ');
    expect(warn.mock.calls[0][0]).not.toContain(blocked);
    expect(JSON.parse(String(warn.mock.calls[0][0]).slice('FILE_LOG_FAILED '.length))).toMatchObject(entry);
  });

  it('파일과 기본 로그가 모두 실패하면 원본 오류 없이 기록 실패를 알린다', async () => {
    const blocked = join(directory, 'blocked');
    await writeFile(blocked, '폴더 대신 파일');
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => { throw new Error(apiKey); });
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    await expect(new IngestionLogService(environment, blocked).write(entry)).resolves.toBeUndefined();
    expect(stderr).toHaveBeenCalledWith('수집 진단 경고 FILE_AND_FALLBACK_FAILED\n');
  });

  it('여러 실행이 동시에 추가해도 각 JSON 기록이 분리된다', async () => {
    const service = new IngestionLogService(environment, directory);
    await Promise.all(Array.from({ length: 10 }, (_, index) => service.write({ ...entry, runId: `run-${index}` })));
    const lines = (await readFile(join(directory, 'policies-import.jsonl'), 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(new Set(lines.map((record) => record.runId)).size).toBe(10);
  });

  it('파일 기록이 5초 지연되면 원래 결과와 별도 경고로 대체 기록하고 늦은 완료를 회수한다', async () => {
    jest.useFakeTimers();
    const fs = require('node:fs/promises') as typeof import('node:fs/promises');
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    let resolve!: () => void;
    jest.spyOn(fs, 'appendFile').mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const operation = new IngestionLogService(environment, directory).write(entry);
    await jest.advanceTimersByTimeAsync(5000);
    await operation;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('OPERATION_TIMEOUT'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"status":"SUCCESS"'));
    resolve(); await jest.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('대체 로그도 5초 동안 응답하지 않으면 별도 경고로 종료한다', async () => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => new Promise<void>(() => {}) as never);
    const fs = require('node:fs/promises') as typeof import('node:fs/promises');
    jest.spyOn(fs, 'mkdir').mockRejectedValueOnce(new Error('기록 실패'));
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const operation = new IngestionLogService(environment, directory).write(entry);
    const outcome = operation.catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith('수집 진단 경고 FILE_AND_FALLBACK_FAILED\n');
  });

});
