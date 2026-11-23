import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';

/** 온통청년 수집 작업이 동시에 2개 이상 돌지 못하게 막는 고유 잠금 번호 */
export const YOUTH_CENTER_INGESTION_LOCK_KEY = '202610180001';

/** DB 연결을 얻어올 때 기다릴 최대 시간 (5초) */
const CONNECTION_WAIT_MS = 5000;
/** DB 쿼리 한 번이 응답할 때까지 기다릴 최대 시간 (30초) */
const RESPONSE_WAIT_MS = 30000;
/** 롤백·잠금 해제·연결 정리를 할 때 기다릴 최대 시간 (5초) */
const CLEANUP_WAIT_MS = 5000;

/** 수집 실행 결과: 정상 완료되었거나, 이미 다른 작업이 실행 중임 */
export type IngestionLockResult<T> = { status: 'COMPLETED'; value: T } | { status: 'ALREADY_RUNNING' };

/** 잠금 획득 직후나 작업이 끝난 뒤 끼어들어 후처리를 할 수 있는 콜백 모음 */
export interface IngestionLockLifecycle {
  /** COMMIT 응답 불명처럼 재사용할 수 없는 업무 오류에서 원래 연결 폐기 판정 */
  shouldDiscard?: (error: unknown) => boolean;
  /** 잠금을 잡은 바로 그 DB 연결(runner)과 세션 정보(owner)로 실행 시작 기록 등을 남김 */
  onAcquired?: (runner: QueryRunner, owner: IngestionRunOwner) => Promise<void>;
  /**
   * 작업이 끝난 뒤 실행 이력에 종료 상태를 남길 때 사용.
   * cleanup()을 호출해 잠금/연결을 풀고, 그동안 쌓인 에러(errors)도 함께 받아 처리함.
   */
  finish?: (cleanup: () => Promise<void>, errors: readonly unknown[]) => Promise<void>;
}

/** 문제가 생긴 DB 연결의 소켓을 강제로 끊거나 드라이버를 닫기 위한 최소 타입 */
interface IngestionPgClient {
  connection: { stream: { destroy(): void } };
  end(): Promise<void>;
}

/** 오염된 연결을 커넥션 풀에 돌려보내지 않고 아예 버리기 위한 TypeORM 내부 메서드 타입 */
type IngestionPostgresRunner = QueryRunner & { releasePostgresConnection(error: Error): Promise<void> };

/** 내부 DB 에러 대신 어느 단계(stage)에서 어떤 이유(reason)로 실패했는지 알려주는 커스텀 에러 */
export class IngestionLockError extends Error {
  constructor(
    readonly stage: 'LOCK' | 'DATABASE' | 'LOCK_RELEASE',
    readonly reason: 'CONNECT_FAILED' | 'ACQUIRE_FAILED' | 'UNLOCK_FAILED' | 'TRANSACTION_NOT_FINISHED'
      | 'ROLLBACK_FAILED' | 'CONNECTION_CLOSE_FAILED' | 'CONNECTION_RELEASE_FAILED' | 'OPERATION_TIMEOUT',
  ) {
    super(`온통청년 수집 잠금 처리에 실패했습니다 (단계: ${stage}, 원인: ${reason}).`);
    this.name = 'IngestionLockError';
  }
}

/**
 * DB 세션 잠금(Advisory Lock)으로 수집 중복 실행을 막고,
 * 타임아웃이나 에러가 나도 DB 연결·트랜잭션·잠금이 엉키지 않게 정리하는 서비스
 */
@Injectable()
export class IngestionLockService {
  private readonly logger = new Logger(IngestionLockService.name);

  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /** 현재 이 연결(세션)이 실제로 잠금을 쥐고 있는지 DB 시스템 뷰로 확인 */
  async getOwner(runner: QueryRunner): Promise<IngestionRunOwner> {
    const owner = await this.findOwner(runner, true);
    if (!owner) throw new IngestionLockError('LOCK', 'ACQUIRE_FAILED');
    return owner;
  }

  /** 현재 DB와 고정 수집 키의 실제 보유 세션 조회. 세션 시작 시각은 원본 정밀도로 유지 */
  async findOwner(runner: QueryRunner, currentSessionOnly = false): Promise<IngestionRunOwner | null> {
    try {
      // pg_locks는 64비트 잠금 키를 상위 32비트(classid)와 하위 32비트(objid)로 쪼개서 저장함
      const rows: IngestionRunOwner[] = await runner.query(`
        SELECT activity.pid, activity.backend_start::text AS "backendStart"
        FROM pg_stat_activity activity
        JOIN pg_locks lock ON lock.pid = activity.pid
        WHERE ($2::boolean = false OR activity.pid = pg_backend_pid()) AND activity.datname = current_database()
          AND lock.locktype = 'advisory' AND lock.granted AND lock.mode = 'ExclusiveLock'
          AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND lock.classid = ($1::bigint >> 32)::oid
          AND lock.objid = ($1::bigint & 4294967295)::oid AND lock.objsubid = 1
      `, [YOUTH_CENTER_INGESTION_LOCK_KEY, currentSessionOnly]);
      if (rows.length === 0) return null;
      const owner = rows[0];
      if (rows.length !== 1 || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0
        || typeof owner.backendStart !== 'string' || !owner.backendStart.trim()) {
        throw new Error('잠금 소유 세션 확인 실패');
      }
      // JS Date 객체로 바꾸면 마이크로초 단위가 잘릴 수 있으므로 DB가 준 문자열 그대로 반환
      return owner;
    } catch (error) {
      if (error instanceof IngestionLockError) throw error;
      throw new IngestionLockError('LOCK', 'ACQUIRE_FAILED');
    }
  }

  /**
   * 전체 실행 흐름:
   * [DB 연결] -> [잠금 시도] -> [onAcquired] -> [수집(work)] -> [롤백/폐기/잠금해제/연결반환]
   */
  async runWithLock<T>(
    work: (queryRunner: QueryRunner) => Promise<T>,
    lifecycle: IngestionLockLifecycle = {},
  ): Promise<IngestionLockResult<T>> {
    const runner = this.dataSource.createQueryRunner() as IngestionPostgresRunner;
    let client: IngestionPgClient | undefined; // 실제 pg 클라이언트 참조
    let acquired = false; // 잠금을 실제로 얻었는지 여부
    let discardRequired = false; // 문제가 생겨서 풀에 돌려보내지 말고 폐기해야 하는지 여부
    let stopped: IngestionLockError | undefined; // 타임아웃 등으로 작업 중단이 확정됐을 때의 에러
    let stage: IngestionLockError['stage'] = 'LOCK'; // 현재 진행 중인 큰 단계
    let rollingBack = false; // 지금 롤백을 수행 중인지 여부
    let result: IngestionLockResult<T> = { status: 'ALREADY_RUNNING' }; // 기본값: 이미 실행 중
    const errors: unknown[] = []; // 실행 및 정리 과정에서 발생한 에러들을 모아두는 배열
    let discardPromise: Promise<void> | undefined; // discard() 중복 실행 방지용 캐시
    let cleanupPromise: Promise<void> | undefined; // cleanup() 중복 실행 방지용 캐시

    /**
     * operation을 실행하되 milliseconds 안에 안 끝나면 타임아웃 에러를 내고
     * stopped 플래그를 켜서 뒤따르는 작업들도 멈추게 만듦
     */
    async function bounded<TValue>(operation: () => Promise<TValue>, milliseconds: number): Promise<TValue> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new IngestionLockError(rollingBack ? 'LOCK_RELEASE' : stage, 'OPERATION_TIMEOUT');
      try {
        return await Promise.race([
          Promise.resolve().then(operation),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { stopped ??= timeout; reject(timeout); }, milliseconds);
          }),
        ]);
      } finally {
        // 성공하든 타임아웃이 나든 걸어둔 타이머는 반드시 해제
        clearTimeout(timer);
      }
    }

    /** 이미 IngestionLockError면 그대로 두고, 아니면 현재 단계/사유로 감싸서 반환 */
    function safeError(error: unknown, reason: IngestionLockError['reason']): IngestionLockError {
      return error instanceof IngestionLockError ? error : new IngestionLockError(stage, reason);
    }

    /**
     * 문제가 생긴 DB 연결을 커넥션 풀에 재사용되지 않도록 폐기함.
     * 여러 곳에서 불러도 실제 폐기 작업은 딱 한 번만 실행되도록 Promise를 공유함.
     */
    async function discard(): Promise<void> {
      discardRequired = true;
      // 아직 연결(client)을 받기 전이면 여기서 끝내고, 나중에 connect()가 끝나면 그때 폐기함
      if (!client) return;
      discardPromise ??= (async () => {
        try { client.connection.stream.destroy(); } // 소켓 강제 종료 시도
        catch {
          errors.push(new IngestionLockError('LOCK_RELEASE', 'CONNECTION_CLOSE_FAILED'));
          // 소켓 직접 종료가 안 돼도 client.end()로 드라이버 종료를 한 번 더 시도
          try { await bounded(() => client!.end(), CLEANUP_WAIT_MS); }
          catch (error) { errors.push(safeError(error, 'CONNECTION_CLOSE_FAILED')); }
        }
        try {
          // TypeORM 풀에서 이 연결을 제거
          await bounded(() => runner.releasePostgresConnection(new Error('수집 연결 폐기')), CLEANUP_WAIT_MS);
        } catch (error) {
          errors.push(safeError(error, 'CONNECTION_RELEASE_FAILED'));
        }
      })();
      await discardPromise;
    }

    // runner.query를 감싸서: 이미 중단/폐기 상태면 즉시 막고, 일반 쿼리는 30초 / 정리 쿼리는 5초 제한을 건다
    const query = runner.query.bind(runner);
    runner.query = async (...args: Parameters<QueryRunner['query']>) => {
      if (stopped) throw stopped;
      if (discardRequired) throw new IngestionLockError(stage, 'CONNECTION_CLOSE_FAILED');
      const value = await bounded(() => query(...args), rollingBack || stage === 'LOCK_RELEASE' ? CLEANUP_WAIT_MS : RESPONSE_WAIT_MS);
      if (stopped) throw stopped; // 쿼리가 끝난 직후 타임아웃이 났을 수도 있으니 한 번 더 체크
      return value;
    };

    // 외부(저장 서비스 등)에서 호출하는 롤백에도 5초 타임아웃을 적용
    const rollback = runner.rollbackTransaction.bind(runner);
    runner.rollbackTransaction = async () => {
      if (stopped) throw stopped;
      rollingBack = true;
      try { await bounded(rollback, CLEANUP_WAIT_MS); }
      finally { rollingBack = false; }
    };

    /**
     * 잠금 해제 및 연결 정리를 담당하는 함수.
     * 여러 번 호출되어도 한 번만 실행되게 cleanupPromise로 잠가둠.
     */
    function cleanup(): Promise<void> {
      cleanupPromise ??= (async () => {
        stage = 'LOCK_RELEASE';
        // 이미 중단됐거나 연결을 버리기로 했으면 잠금 해제 쿼리 대신 바로 연결 폐기로 직행
        if (stopped || discardRequired) { await discard(); return; }

        if (acquired) {
          try {
            const rows: { released: boolean }[] = await runner.query(
              'SELECT pg_advisory_unlock($1::bigint) AS released', [YOUTH_CENTER_INGESTION_LOCK_KEY],
            );
            if (rows[0]?.released !== true) throw new Error('잠금 반환 확인 실패');
          } catch (error) {
            errors.push(safeError(error, 'UNLOCK_FAILED'));
            await discard(); // 잠금 해제가 제대로 안 됐으면 연결 자체를 버리는 게 안전
            return;
          }
        }
        try {
          // 정상 상태면 커넥션 풀에 연결을 반납
          await bounded(() => runner.release(), CLEANUP_WAIT_MS);
        } catch (error) {
          errors.push(safeError(error, 'CONNECTION_RELEASE_FAILED'));
          await discard();
        }
      })();
      return cleanupPromise;
    }

    try {
      // 1단계: DB 연결 확보 (최대 5초 대기)
      try {
        await bounded(async () => {
          client = await runner.connect();
          // 5초가 지나 이미 stopped가 된 뒤 연결이 늦게 들어온 경우 -> 즉시 폐기
          if (stopped) {
            const previousErrorCount = errors.length;
            await discard();
            // 이번 discard() 과정에서 새로 추가된 에러만 골라서 로그 남김
            for (const error of errors.slice(previousErrorCount)) {
              if (!(error instanceof IngestionLockError)) continue;
              try { this.logger.error(`늦게 확보한 수집 연결 정리 실패: ${error.stage} / ${error.reason}`); }
              catch { /* 로그 출력 실패가 전체 흐름을 망가뜨리지 않도록 무시 */ }
            }
            throw stopped;
          }
        }, CONNECTION_WAIT_MS);
      } catch (error) {
        throw safeError(error, 'CONNECT_FAILED');
      }

      // 2단계: 세션 잠금 획득 시도 (기다리지 않고 즉시 true/false 반환)
      try {
        const rows: { acquired: boolean }[] = await runner.query(
          'SELECT pg_try_advisory_lock($1::bigint) AS acquired', [YOUTH_CENTER_INGESTION_LOCK_KEY],
        );
        if (typeof rows[0]?.acquired !== 'boolean') throw new Error('잠금 결과 형식 오류');
        acquired = rows[0].acquired;
      } catch (error) {
        // 쿼리 응답이 끊겼을 뿐 서버에선 이미 잠금을 잡았을 수 있으므로 연결을 재사용하지 않고 폐기
        discardRequired = true;
        throw safeError(error, 'ACQUIRE_FAILED');
      }

      // 3단계: 잠금을 얻었을 때만 실제 수집 실행 (못 얻었으면 이미 돌고 있는 것으로 간주하고 종료)
      if (acquired) {
        if (lifecycle.onAcquired) await lifecycle.onAcquired(runner, await this.getOwner(runner));
        if (stopped) throw stopped;
        stage = 'DATABASE';
        const value = await work(runner);
        // work 안에서 타임아웃 에러를 catch해서 삼켰더라도 stopped가 켜져 있으면 성공 처리하지 않음
        if (stopped) throw stopped;
        result = { status: 'COMPLETED', value };
      } else {
        this.logger.log('온통청년 정책 수집이 이미 실행 중이므로 추가 실행을 건너뜁니다.');
      }
    } catch (error) {
      if (lifecycle.shouldDiscard?.(error)) discardRequired = true;
      errors.push(error);
    } finally {
      // 4단계: 성공하든 실패하든 마지막에 실행되는 자원 정리 블록
      stage = 'LOCK_RELEASE';

      // 커밋/롤백이 안 된 트랜잭션이 남아 있으면 먼저 롤백 시도
      if (!stopped && !discardRequired && runner.isTransactionActive) {
        if (errors.length === 0) errors.push(new IngestionLockError(stage, 'TRANSACTION_NOT_FINISHED'));
        try {
          await runner.rollbackTransaction();
          // 롤백을 불렀는데도 트랜잭션이 살아있으면(예: 중첩 트랜잭션 꼬임) 연결을 폐기 대상으로 표시
          discardRequired = runner.isTransactionActive;
        } catch (error) {
          errors.push(safeError(error, 'ROLLBACK_FAILED'));
          discardRequired = true;
        }
      }

      // 중단됐거나 폐기가 필요한 연결이면 먼저 소켓/풀에서 버림
      if (stopped || discardRequired) await discard();

      try {
        // 잠금을 잡았던 경우에만 finish 훅을 실행해 종료 기록을 남김
        if (acquired && lifecycle.finish) await lifecycle.finish(cleanup, errors);
      } catch (error) {
        errors.push(error);
      } finally {
        // finish 안에서 cleanup을 안 불렀거나 에러가 났어도 최종적으로 한 번은 정리 실행
        await cleanup();
      }
    }

    // 누적된 에러가 1개면 그대로 던지고, 여러 개면 AggregateError로 묶어서 던짐
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, '온통청년 수집 작업 또는 자원 정리 중 여러 오류가 발생했습니다.');
    return result;
  }
}
