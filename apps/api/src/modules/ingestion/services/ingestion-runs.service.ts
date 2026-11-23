import { Inject, Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import type { SafeIngestionFailure } from '@youth-kkultong/shared';
import { safeIngestionFailureSchema } from '@youth-kkultong/shared';
import { IngestionRunRepository } from '../repositories/ingestion-run.repository';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import { IngestionLogError, IngestionLogService } from './ingestion-log.service';
import type { IngestionLogEntry } from './ingestion-log.service';
import { IngestionLockError } from './ingestion-lock.service';

/** 종료 기록 실패의 안전한 코드 */
export class IngestionRunFinishError extends Error {
  readonly stage = 'RUN_STATE';
  constructor(readonly reason: 'RECORD_WRITE_FAILED' | 'OPERATION_TIMEOUT') {
    super(`수집 종료 기록 실패: ${reason}`);
    this.name = 'IngestionRunFinishError';
  }
}

/** 실제 PostgreSQL 연결을 풀에서 제거하기 위한 기능 */
type FinishRunner = QueryRunner & { releasePostgresConnection(error: Error): Promise<void> };

/** 실행 결과의 확정 증거를 보존하면서 종료 기록과 자원 정리 순서를 관리 */
@Injectable()
export class IngestionRunsService {
  constructor(
    @Inject(DataSource) private readonly source: DataSource,
    @Inject(IngestionRunRepository) private readonly runs: IngestionRunRepository,
    @Inject(IngestionLogService) private readonly logs: IngestionLogService,
  ) {}

  /** 잠금 서비스의 finish 콜백에서 실행 행 잠금, 원래 연결 정리, 최종 기록 순서로 종료 */
  async finish(
    id: string, owner: IngestionRunOwner, entry: IngestionLogEntry,
    cleanup: () => Promise<void>, errors: readonly unknown[],
  ): Promise<void> {
    const runner = this.source.createQueryRunner() as FinishRunner;
    let client: { connection: { stream: { destroy(): void } } } | undefined;
    let stopped = false;
    let cleaned: Promise<void> | undefined;
    let discarded: Promise<void> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const ownErrors: unknown[] = [];
    const failures: SafeIngestionFailure[] = [];
    let finalEntry: IngestionLogEntry = { ...entry, runId: id, event: 'RUN_FINISHED' };

    /** 원래 잠금 연결의 정리를 한 번만 실행 */
    function clean(): Promise<void> { return cleaned ??= Promise.resolve().then(cleanup); }
    /** 전체 상한 이후 늦은 실행의 로그와 DB 변경을 차단 */
    function check(): void { if (stopped) throw new IngestionRunFinishError('OPERATION_TIMEOUT'); }
    /** 작업 응답이 없으면 연결을 사용 불가로 표시 */
    async function wait<T>(operation: () => Promise<T>, ms: number): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([Promise.resolve().then(operation), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { stopped = true; reject(new IngestionRunFinishError('OPERATION_TIMEOUT')); }, ms);
        })]);
      } finally { clearTimeout(timer); }
    }
    /** 시간 초과와 실패한 연결의 소켓 종료 및 풀 제거 */
    async function discard(): Promise<void> {
      stopped = true;
      if (!client) return;
      discarded ??= (async () => {
        try { client.connection.stream.destroy(); }
        catch { ownErrors.push(new IngestionLockError('LOCK_RELEASE', 'CONNECTION_CLOSE_FAILED')); }
        try { await wait(() => runner.releasePostgresConnection(new Error('종료 기록 연결 폐기')), 5000); }
        catch { ownErrors.push(new IngestionLockError('LOCK_RELEASE', 'CONNECTION_RELEASE_FAILED')); }
      })();
      await discarded;
    }
    const query = runner.query.bind(runner);
    runner.query = async (...args: Parameters<QueryRunner['query']>) => {
      check();
      const result = await wait(() => query(...args), 5000);
      check();
      return result;
    };

    try {
      await wait(async () => {
        client = await runner.connect();
        if (stopped) { await discard(); check(); }
      }, 5000);
      // 트랜잭션 전체 상한은 BEGIN 요청 직전부터 계산. 뒤늦은 흐름은 check로 차단
      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => { stopped = true; reject(new IngestionRunFinishError('OPERATION_TIMEOUT')); }, 20000);
      });
      await Promise.race([timeout, (async () => {
        await runner.startTransaction();
        await runner.query("SET LOCAL lock_timeout = '5s'");
        await runner.query("SET LOCAL statement_timeout = '5s'");
        await runner.query("SET LOCAL idle_in_transaction_session_timeout = '20s'");
        const run = await this.runs.lockForFinish(runner.manager, id, owner);
        check();
        // 실행 행을 잠근 동안 수집 잠금을 반환해 다음 실행의 복구와 종료 기록이 엇갈리지 않게 처리
        await clean();
        check();
        failures.push(...errors.flatMap((error) => this.describeFailure(error, entry.stage)));
        for (const failure of entry.failures ?? []) {
          const { stage, reason, pageNum, attempts, httpStatus, code } = failure;
          const parsed = safeIngestionFailureSchema.safeParse({ stage, reason, pageNum, attempts, httpStatus, code });
          failures.push(parsed.success ? parsed.data : { stage: entry.stage, reason: 'UNEXPECTED_ERROR' });
        }
        if (run.commitOutcome !== 'COMMITTED' && failures.length === 0) {
          failures.push({ stage: 'RUN_STATE', reason: 'RECORD_WRITE_FAILED' });
          ownErrors.push(new IngestionRunFinishError('RECORD_WRITE_FAILED'));
        }
        // 메모리의 오래된 건수와 반영 여부 대신 잠금 아래에서 읽은 DB 증거로 최종 로그 구성
        const result = run.result;
        finalEntry = { ...finalEntry, commitOutcome: run.commitOutcome,
          saved: run.commitOutcome === 'COMMITTED' ? true : run.commitOutcome === 'UNKNOWN' ? null : false,
          counts: result ? { NEW: result.counts.NEW, CHANGED: result.counts.CHANGED, UNCHANGED: result.counts.UNCHANGED } : null,
          missingCount: result?.counts.MISSING ?? null, reviewCreatedCount: result?.reviewCreatedCount ?? null,
          reviewSupersededCount: result?.reviewSupersededCount ?? null, publicViewUpdatedCount: result?.publicViewUpdatedCount ?? null,
          status: failures.length ? 'FAILED' : 'SUCCESS', stage: failures[0]?.stage ?? 'COMPLETE', failures: [...failures] };
        try {
          await this.logs.write(finalEntry, { onFailure: (reason) => {
            if (!stopped) { failures.push({ stage: 'LOG', reason }); ownErrors.push(new IngestionLogError(reason)); }
          } });
        } catch (error) { check(); failures.push(...this.describeFailure(error, 'LOG')); ownErrors.push(error); }
        check();
        if (failures.length) await this.runs.markFailed(runner.manager, id, owner, failures[0].stage, failures);
        else await this.runs.markSuccess(runner.manager, id, owner);
        check();
        await runner.commitTransaction();
        check();
      })()]);
      clearTimeout(deadline);
    } catch (error) {
      ownErrors.push(error instanceof IngestionRunFinishError ? error : new IngestionRunFinishError('RECORD_WRITE_FAILED'));
      // 실패한 종료 연결을 먼저 폐기하고 원래 수집 연결의 정리도 반드시 계속 실행
      await discard();
      try { await clean(); } catch (cleanupError) { ownErrors.push(cleanupError); }
      try {
        await this.logs.write({ ...finalEntry, status: 'FAILED', stage: 'RUN_STATE', failures: [
          ...failures, { stage: 'RUN_STATE', reason: 'RECORD_WRITE_FAILED' },
          ...ownErrors.flatMap((failure) => this.describeFailure(failure, 'RUN_STATE')),
        ] }, { fallbackOnly: true, onFailure: () => {} });
      } catch (logError) { ownErrors.push(logError); }
    } finally {
      clearTimeout(deadline);
      try { await clean(); } catch (error) { if (!ownErrors.includes(error)) ownErrors.push(error); }
      if (!stopped) {
        try { await wait(() => runner.release(), 5000); }
        catch (error) { ownErrors.push(error); await discard(); }
      }
    }
    if (ownErrors.length) throw new AggregateError(ownErrors, '수집 종료 기록 또는 정리에 실패했습니다.');
  }

  /** 원본 메시지를 제외하고 알려진 오류의 위치와 코드만 추출 */
  private describeFailure(error: unknown, stage: IngestionLogEntry['stage']): SafeIngestionFailure[] {
    if (error instanceof AggregateError) return error.errors.flatMap((item: unknown) => this.describeFailure(item, stage));
    if (error instanceof IngestionLockError || error instanceof IngestionRunFinishError) return [{ stage: error.stage, reason: error.reason }];
    if (error instanceof IngestionLogError) return [{ stage: 'LOG', reason: error.reason }];
    if (error instanceof QueryFailedError) {
      const code = (error.driverError as { code?: string }).code;
      return [{ stage: 'DATABASE', reason: 'QUERY_FAILED', ...(/^[0-9A-Z]{5}$/.test(code ?? '') ? { code } : {}) }];
    }
    return [{ stage, reason: 'UNEXPECTED_ERROR' }];
  }
}
