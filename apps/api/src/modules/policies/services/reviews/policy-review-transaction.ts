import { Logger } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import type { DataSource, QueryRunner } from 'typeorm';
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

/** 개별/일괄 트랜잭션을 선택 (롤백이 확인된 DB 충돌만 한 번 재시도) */
export async function runReviewTransaction<T>(
  source: DataSource,
  work: (context: ReviewTransactionContext) => Promise<T>,
  options?: ReviewExecutionOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      // 일괄 검수인 경우: 엄격한 타임아웃 및 방어 로직 적용
      if (options?.batch) {
        return await runBatchReviewOnce(source, work);
      }

      // 개별 검수인 경우: TypeORM 기본 트랜잭션 사용
      return await source.transaction(
        'READ COMMITTED',
        (manager) => work({ manager, markWriteStarted: () => {} })
      );
    } catch (error) {
      const original = error instanceof ReviewExecutionError ? error.cause : error;
      // 이미 재시도 했거나, 재시도 불가능한 경우 중단
      if (attempt >= 2 || !isRetryableConflict(original)) throw error;

      // 일괄 모드는 반드시 롤백이 끝났을 때만 재시도
      if (options?.batch) {
        const rollbackIsCertain = error instanceof ReviewExecutionError
          && error.commitOutcome === 'NOT_COMMITTED'
          && error.rollbackConfirmed;
        if (!rollbackIsCertain) throw error;
      }
    }
  }
}

/** 일괄 검수 (단, 개별 처리): 한 후보의 연결 확보부터 확정, 롤백과 반환까지 제한된 대기로 실행 */
async function runBatchReviewOnce<T>(
  source: DataSource,
  work: (context: ReviewTransactionContext) => Promise<T>,
): Promise<T> {
  // ==== 변수 선언 ==== //
  const runner = source.createQueryRunner() as ReviewPostgresRunner;
  let client: ReviewPgClient | undefined;
  let stopped = false; // 타임아웃 발생 시 전체 흐름을 강제 중단하는 플래그
  let stage: ReviewExecutionError['stage'] = 'CONNECT';
  let cleaning = false;
  let rollbackConfirmed = false;
  let committed = false;
  let writesStarted = false; // 실제 데이터 변경이 시작되었는지 여부
  const timeoutError = new Error('OPERATION_TIMEOUT');

  // ==== 함수 선언 ==== //

  /** 지정된 시간 안에 작업이 끝나지 않으면 타임아웃 에러를 발생 */
  async function bounded<TValue>(
    operation: () => Promise<TValue>,
    milliseconds: number
  ): Promise<TValue> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 배열에 들어간 Promise 2개 중 먼저 끝나는 것만 성공 처리
      return await Promise.race([
        // Promise 1 (이 실행 함수가 먼저 끝나면 성공. milliseconds 보다 빨리 끝내야함)
        Promise.resolve().then(operation),
        // Promise 2 (이 타임아웃 함수가 먼저 끝나면 타임아웃 발생)
        // 참고: new Promise<never> 는 리턴 값 없다는 뜻, _resolve의 _는 선언했으나 안쓴다는 뜻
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

  // ==== 로직 실행 ==== //

  // runner의 query 실행을 가로채서, 타임아웃 상태이거나 응답이 느리면 즉시 차단
  const query = runner.query.bind(runner);
  runner.query = async (...args: Parameters<QueryRunner['query']>) => {
    if (stopped) throw timeoutError;
    const value = await bounded(() => query(...args), cleaning ? CLEANUP_WAIT_MS : SQL_RESPONSE_WAIT_MS);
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

    // [2단계] 트랜잭션 시작 및 DB 레벨 타임아웃 설정 (락 2초, SQL 5초 제한)
    stage = 'BEGIN';
    await bounded(() => runner.startTransaction('READ COMMITTED'), SQL_RESPONSE_WAIT_MS);
    stage = 'CONFIGURE';
    await runner.query("SET LOCAL lock_timeout = '2s'");
    await runner.query("SET LOCAL statement_timeout = '5s'");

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
    await bounded(() => runner.commitTransaction(), SQL_RESPONSE_WAIT_MS);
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
        rollbackConfirmed = true;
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
