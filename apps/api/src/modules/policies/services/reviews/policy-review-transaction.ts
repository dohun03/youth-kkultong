import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import type { DataSource, QueryRunner } from 'typeorm';
import { acquirePolicyWriteLock, PolicyWriteBusyError } from '../../repositories/policy-write-lock';
import { ReviewExecutionError } from '../../types/policy-review-execution.types';
import type { ReviewExecutionOptions, ReviewTransactionContext } from '../../types/policy-review-execution.types';

/** PostgreSQL 전용 연결 폐기에 필요한 현재 TypeORM/pg 드라이버의 최소 기능 */
interface ReviewPostgresRunner extends QueryRunner {
  releasePostgresConnection(error: Error): Promise<void>;
}
/** pg 소켓을 즉시 종료해 재사용과 후속 SQL 전송을 막는 연결 */
interface ReviewPgClient { connection: { stream: { destroy(): void } } }

const logger = new Logger('PolicyReviewTransaction');
const CONNECTION_WAIT_MS = 5000;    // DB 연결 대기: 최대 5초
const SQL_RESPONSE_WAIT_MS = 10000; // SQL 응답 대기: 최대 10초
const CLEANUP_WAIT_MS = 5000;       // 롤백/정리 작업 대기: 최대 5초

/** DB가 트랜잭션 취소를 확정한 교착과 직렬화 실패인지 확인 */
function isRetryableConflict(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const code = error.driverError?.code;
  return code === '40P01' || code === '40001'; // 40P01: 데드락, 40001: 직렬화 실패
}

/** 로그 기록 */
function logFailure(stage: string, timeout: boolean): void {
  try { logger.error(`검수 실행 오류: ${stage} / ${timeout ? 'OPERATION_TIMEOUT' : 'OPERATION_FAILED'}`); }
  catch { /* 로거 실패는 영향 X */ }
}

/**
 * 후보 하나의 검수를 실행하고 롤백이 확인된 DB 충돌만 한 번 재시도
 * 개별 검수는 원래 오류를 전달하고 일괄 검수는 후보별 반영 여부까지 전달
 */
export async function runReviewTransaction<T>(
  source: DataSource,
  work: (context: ReviewTransactionContext) => Promise<T>,
  options?: ReviewExecutionOptions,
): Promise<T> {
  const batch = options?.batch === true;
  for (let attempt = 1; ; attempt++) {
    try {
      return await runReviewOnce(source, work, batch);
    } catch (error) {
      if (!(error instanceof ReviewExecutionError)) throw error;
      if (attempt === 1 && error.rollbackConfirmed && error.commitOutcome === 'NOT_COMMITTED'
        && isRetryableConflict(error.cause)) continue;

      if (batch) throw error;
      if (error.cause instanceof PolicyWriteBusyError) {
        throw new ServiceUnavailableException({ code: 'SERVICE_UNAVAILABLE' });
      }
      throw error.cause;
    }
  }
}

/** 한 후보의 연결 확보부터 전역 잠금, 쓰기, 확정 또는 취소와 연결 정리까지 실행 */
async function runReviewOnce<T>(
  source: DataSource,
  work: (context: ReviewTransactionContext) => Promise<T>,
  batch: boolean,
): Promise<T> {
  // 일괄 요청의 SQL 응답 상한은 개별 요청의 기본 대기 설정과 분리
  const sqlWait = batch ? SQL_RESPONSE_WAIT_MS : undefined;
  const runner = source.createQueryRunner() as ReviewPostgresRunner;
  let client: ReviewPgClient | undefined;
  let stopped = false; // 타임아웃 발생 시 전체 흐름을 강제 중단하는 플래그
  let stage: ReviewExecutionError['stage'] = 'CONNECT';
  let cleaning = false;
  let rollbackConfirmed = false;
  let committed = false;
  let writesStarted = false; // 실제 데이터 변경이 시작되었는지 여부
  const timeoutError = new Error('OPERATION_TIMEOUT');

  /** 대기 상한이 정해진 작업은 시간이 지나면 중단하고 이후 SQL도 차단 */
  async function bounded<TValue>(
    operation: () => Promise<TValue>,
    milliseconds: number | undefined,
  ): Promise<TValue> {
    if (milliseconds === undefined) return operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 배열에 들어간 Promise 2개 중 먼저 끝나는 것만 성공 처리
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { stopped = true; reject(timeoutError); }, milliseconds);
        })
      ]);
    } finally {
      // 작업이 시간안에 끝난 경우 남은 타이머를 정리
      clearTimeout(timer);
    }
  }

  /** 문제가 생긴 물리 소켓을 강제로 끊고, 풀에서 해당 연결을 완전히 제거 */
  async function discard(): Promise<void> {
    stopped = true;
    if (!client) return;
    // 소켓 종료
    try { client.connection.stream.destroy(); } catch { logFailure('SOCKET_CLOSE', false); }
    // 풀에서 연결 제거
    try {
      await bounded(
        () => runner.releasePostgresConnection(new Error('검수 연결 폐기')),
        CLEANUP_WAIT_MS
      );
    } catch (error) { logFailure('DISCARD', error === timeoutError); }
  }

  // runner의 query 실행을 가로채서, 타임아웃 상태이거나 응답이 느리면 즉시 차단
  const query = runner.query.bind(runner);
  runner.query = async (...args: Parameters<QueryRunner['query']>) => {
    if (stopped) throw timeoutError;
    const value = await bounded(() => query(...args), cleaning ? CLEANUP_WAIT_MS : sqlWait);
    if (stopped) throw timeoutError;
    return value;
  };

  try {
    // [1단계] 제한 시간 내에 DB 커넥션 확보
    await bounded(async () => {
      const acquired: ReviewPgClient = await runner.connect();
      client = acquired;
      if (stopped) { await discard(); throw timeoutError; }
    }, CONNECTION_WAIT_MS);

    // [2단계] 원본을 읽기 전에 수집과 같은 전역 잠금을 최대 5초 대기
    stage = 'BEGIN';
    await bounded(() => runner.startTransaction('READ COMMITTED'), sqlWait);
    stage = 'CONFIGURE';
    await acquirePolicyWriteLock(runner, 'REVIEW');
    // 일괄 검수의 행 잠금과 SQL 실행 제한은 전역 잠금을 얻은 뒤에만 적용
    if (batch) {
      await runner.query("SET LOCAL lock_timeout = '2s'");
      await runner.query("SET LOCAL statement_timeout = '5s'");
    }

    // [3단계] 읽기/쓰기
    stage = 'READ';
    /** 비즈니스 로직 안에서 실제 쓰기 작업이 시작될 때 호출되는 함수 */
    const markWriteStarted = () => {
      if (stopped) throw timeoutError;
      writesStarted = true;
      stage = 'WRITE';
    };
    // 서비스로부터 받은 함수(비즈니스 로직: 읽기/쓰기) 실행
    const result = await work({ manager: runner.manager, markWriteStarted });
    if (stopped) throw timeoutError;

    // [4단계] 커밋
    stage = 'COMMIT';
    await bounded(() => runner.commitTransaction(), sqlWait);
    committed = true;

    return result;

  } catch (error) {
    const failedStage = stage;
    if (error === timeoutError) logFailure(failedStage, true);
    // 타임아웃이면 실행 중 SQL을 이어가지 않고 먼저 연결 폐기
    if (stopped) await discard();
    else if (runner.isTransactionActive) {
      cleaning = true;
      try {
        await bounded(() => runner.rollbackTransaction(), CLEANUP_WAIT_MS);
        rollbackConfirmed = !runner.isTransactionActive;
        if (!rollbackConfirmed) await discard();
      } catch (cleanupError) {
        logFailure('ROLLBACK', cleanupError === timeoutError);
        await discard();
      }
    }
    let commitOutcome: ReviewExecutionError['commitOutcome'] = 'UNKNOWN';
    if (!writesStarted) {
      // 저장을 시작하기 전에 실패한 경우
      commitOutcome = 'NOT_COMMITTED';
    } else if (rollbackConfirmed && failedStage !== 'COMMIT') {
      // COMMIT 이전의 쓰기를 롤백한 경우
      commitOutcome = 'NOT_COMMITTED';
    } else if (rollbackConfirmed && isRetryableConflict(error)) {
      // COMMIT 단계라도 DB가 취소를 확정한 충돌이며 롤백까지 확인한 경우
      commitOutcome = 'NOT_COMMITTED';
    }
    // COMMIT 응답 유실 뒤 ROLLBACK 성공만으로는 미반영을 확정할 수 없음
    if (commitOutcome === 'UNKNOWN' && !stopped) await discard();
    throw new ReviewExecutionError(failedStage, commitOutcome,
      error === timeoutError ? 'OPERATION_TIMEOUT' : 'OPERATION_FAILED', rollbackConfirmed, error);
  } finally {
    // 성공 확정 뒤 반환 실패는 결과를 바꾸지 않고 안전한 로그와 연결 폐기로 처리
    if (!stopped) {
      try { await bounded(() => runner.release(), CLEANUP_WAIT_MS); }
      catch (error) {
        logFailure(committed ? 'RELEASE_AFTER_COMMIT' : 'RELEASE', error === timeoutError);
        await discard();
      }
    }
  }
}
