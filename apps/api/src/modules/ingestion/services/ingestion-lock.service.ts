import type { IngestionSource } from '@youth-kkultong/shared';
import { POLICY_WRITE_LOCK_SQL } from '../../policies/repositories/policy-write-lock';
import { IngestionError } from '../errors/ingestion-error';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';

/** 온통청년 수집 작업이 동시에 2개 이상 돌지 못하게 막는 고유 잠금 번호 */
export const YOUTH_CENTER_INGESTION_LOCK_KEY = '202610180001';
const ingestionLockKeys: Record<IngestionSource, string> = {
  youthcenter: YOUTH_CENTER_INGESTION_LOCK_KEY,
  gov24: '202610180002',
};

/** DB 연결을 얻어올 때 기다릴 최대 시간 (5초) */
const CONNECTION_WAIT_MS = 5000;
/** DB 쿼리 한 번이 응답할 때까지 기다릴 최대 시간 (30초) */
const RESPONSE_WAIT_MS = 30000;
/** 롤백·잠금 해제·연결 정리를 할 때 기다릴 최대 시간 (5초) */
const CLEANUP_WAIT_MS = 5000;

/** 수집 실행 결과: 정상 완료되었거나, 이미 다른 작업이 실행 중임 */
export type IngestionLockResult<T> = { status: 'COMPLETED'; value: T } | { status: 'ALREADY_RUNNING' };

/** 문제가 생긴 DB 연결의 소켓을 강제로 끊거나 드라이버를 닫기 위한 최소 타입 */
interface IngestionPgClient {
  connection: { stream: { destroy(): void } };
  end(): Promise<void>;
}

/** 오염된 연결을 커넥션 풀에 돌려보내지 않고 아예 버리기 위한 TypeORM 내부 메서드 타입 */
type IngestionPostgresRunner = QueryRunner & { releasePostgresConnection(error: Error): Promise<void> };

/** 업무 오류와 정리 오류가 겹치면 둘 다 호출자에게 전달 */
export function throwCollectedErrors(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, '수집 작업과 자원 정리 중 오류가 발생했습니다.');
}

/** 수집 전용 DB 연결의 시간 제한, 중복 실행 방지 잠금, 정상 반환 또는 오류 시 폐기 처리 담당 */
export class IngestionConnection {
  // 연결 확보와 정리 중 발생한 문제를 출력할 Nest 로거
  private readonly logger = new Logger(IngestionConnection.name);
  // connect()에서 확보한 PostgreSQL 연결 객체. 장애 시 소켓을 끊고 연결을 폐기할 때 사용
  private client?: IngestionPgClient;
  // 이 연결이 중복 실행 방지용 세션 잠금을 획득했는지 표시. 정상 종료 시 잠금 해제 여부 판단에 사용
  private acquired = false;
  // 시간 초과나 연결 이상으로 더 이상 사용할 수 없게 된 원인. 값이 있으면 후속 쿼리를 차단하고 연결 폐기
  private stopped?: IngestionError;
  // 최초 close()에서 시작한 정리 작업. 이후 close() 호출도 이 작업을 기다려 중복 잠금 해제와 연결 반납 방지
  private closing?: Promise<void>;
  // 최초 discard()에서 시작한 폐기 작업. 여러 오류 경로가 겹쳐도 소켓 종료와 풀 제거를 한 번만 수행
  private discarding?: Promise<void>;
  // 이 연결에서 발생한 오류에 붙일 단계. 잠금 획득, DB 작업, 연결 정리 중 어디서 실패했는지 구분
  private stage: IngestionError['stage'] = 'LOCK';
  // 쿼리 응답을 기다릴 최대 시간(밀리초). 생성 시 지정하고 연결 정리 단계에서는 5초로 변경
  private queryWait: number;

  constructor(readonly runner: QueryRunner, queryWait = RESPONSE_WAIT_MS, readonly source: IngestionSource = 'youthcenter') {
    this.queryWait = queryWait;
    // 쿼리 전후로 연결 상태 확인. 응답을 기다리다 시간 초과가 나면 늦은 응답으로 다음 쿼리를 실행하는 것을 차단
    const query = runner.query.bind(runner);
    runner.query = async (...args: Parameters<QueryRunner['query']>) => {
      this.check();
      // 전역 잠금은 DB가 60초 만에 내린 대기 초과 결과까지 받을 수 있도록 통신 여유 5초를 추가
      const waitMs = args[0] === POLICY_WRITE_LOCK_SQL ? 65_000 : this.queryWait;
      const result = await this.wait(query(...args), waitMs);
      this.check();
      return result;
    };
    const rollback = runner.rollbackTransaction.bind(runner);
    runner.rollbackTransaction = async () => {
      this.check();
      const stage = this.stage;
      this.stage = 'LOCK_RELEASE';
      try { await this.wait(rollback(), CLEANUP_WAIT_MS); }
      finally { this.stage = stage; }
    };
  }

  /** 앞선 작업에서 시간 초과나 연결 이상이 확인되었으면 오류를 던져 다음 DB 명령 실행 차단 */
  check(): void {
    if (this.stopped) throw this.stopped;
  }

  /** 실행할 작업의 대기가 상한을 넘기면 이 연결 전체를 폐기 대상으로 표시 */
  async wait<T>(operation: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new IngestionError(this.stage, 'OPERATION_TIMEOUT');
            // 시간 초과는 서버에서 SQL이 취소됐다는 뜻이 아니므로 이 연결을 폐기 대상으로 표시
            this.stopped ??= error;
            reject(error);
          }, ms);
        })
      ]);
    } finally { clearTimeout(timer); }
  }

  /** 연결 풀에서 전용 DB 연결을 확보하고, 대기 제한 시간을 넘겨 도착한 연결은 즉시 폐기 */
  async connect(): Promise<void> {
    try {
      await this.wait(this.runner.connect().then(async (client: IngestionPgClient) => {
        this.client = client;
        if (this.stopped) {
          const errors: IngestionError[] = [];
          await this.discard(errors);
          for (const error of errors) {
            try { this.logger.error(`늦게 확보한 수집 연결 정리 실패: ${error.stage} / ${error.reason}`); }
            catch { /* 진단 출력 수단도 사용할 수 없는 경우 */ }
          }
        }
      }), CONNECTION_WAIT_MS);
      this.check();
    } catch (error) {
      throw this.safeError(error, 'CONNECT_FAILED');
    }
  }

  /** 고정된 수집 키로 DB 세션 잠금을 시도해 획득 여부를 반환하고, 응답 확인 실패 시 연결을 폐기 대상으로 표시 */
  async tryLock(announceDuplicate = true): Promise<boolean> {
    try {
      const rows = await this.runner.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [ingestionLockKeys[this.source]]);
      if (typeof rows[0]?.acquired !== 'boolean') throw new Error();
      this.acquired = rows[0].acquired;
      if (!this.acquired && announceDuplicate) {
        try { this.logger.log(`${this.source === 'gov24' ? '정부24' : '온통청년'} 정책 수집이 이미 실행 중이므로 추가 실행을 건너뜁니다.`); }
        catch { /* 중복 결과는 호출자와 최종 수집 기록에도 전달 */ }
      }
      this.stage = 'DATABASE';
      return this.acquired;
    } catch (error) {
      this.stopped ??= this.safeError(error, 'ACQUIRE_FAILED');
      throw this.stopped;
    }
  }

  /** 종료 기록 전에 남아 있는 트랜잭션을 롤백하고, 사용할 수 없는 연결은 폐기 */
  async endTransaction(errors: unknown[]): Promise<void> {
    // 연결이 사용 가능한 상태이고 아직 열린 트랜잭션이 있을 때만 롤백 명령 전송
    if (!this.stopped && this.runner.isTransactionActive) {
      if (!errors.length) errors.push(new IngestionError('LOCK_RELEASE', 'TRANSACTION_NOT_FINISHED'));
      // 정상 저장의 커밋은 saveCollection()에서 완료. 여기까지 남은 미완료 작업은 취소
      try {
        await this.runner.rollbackTransaction();
      } catch (error) {
        this.stopped ??= this.safeError(error, 'ROLLBACK_FAILED', 'LOCK_RELEASE');
        errors.push(this.stopped);
      }
      if (this.runner.isTransactionActive) this.stopped ??= new IngestionError('LOCK_RELEASE', 'TRANSACTION_NOT_FINISHED');
    }
    // 시간 초과 등으로 사용이 중단된 연결은 소켓을 끊고 풀에서 제거
    if (this.stopped) await this.discard(errors);
  }

  /** 문제가 생긴 연결의 소켓을 끊고 연결 풀에서 제거, 정리 중 발생한 오류도 호출부의 원본 배열에 추가 */
  async discard(errors: unknown[]): Promise<void> {
    this.stopped ??= new IngestionError('LOCK_RELEASE', 'CONNECTION_CLOSE_FAILED');
    const client = this.client;
    if (!client) return;

    this.discarding ??= (async () => {
      this.stage = 'LOCK_RELEASE';
      try { client.connection.stream.destroy(); }
      catch {
        errors.push(new IngestionError(this.stage, 'CONNECTION_CLOSE_FAILED'));
        try { await this.wait(client.end(), CLEANUP_WAIT_MS); }
        catch (error) { errors.push(this.safeError(error, 'CONNECTION_CLOSE_FAILED')); }
      }

      try {
        const runner = this.runner as IngestionPostgresRunner;
        await this.wait(runner.releasePostgresConnection(new Error('수집 연결 폐기')), CLEANUP_WAIT_MS);
      } catch (error) { errors.push(this.safeError(error, 'CONNECTION_RELEASE_FAILED')); }
    })();
    await this.discarding;
  }

  /** 잠금을 반환하고 연결을 풀에 반납. 종료와 예외 정리가 겹쳐도 한 번만 수행 */
  close(errors: unknown[]): Promise<void> {
    // 정상 종료와 예외 정리가 겹쳐도 최초 반환 작업을 함께 기다려 같은 연결의 이중 반납 방지
    this.closing ??= this.release(errors);
    return this.closing;
  }

  /** 획득했던 수집 잠금을 해제한 뒤 연결을 풀에 반환하고, 어느 단계든 실패하면 해당 연결 폐기 */
  private async release(errors: unknown[]): Promise<void> {
    this.stage = 'LOCK_RELEASE';
    this.queryWait = CLEANUP_WAIT_MS;
    if (this.stopped) return this.discard(errors);
    if (this.acquired) {
      try {
        const rows = await this.runner.query('SELECT pg_advisory_unlock($1::bigint) AS released', [ingestionLockKeys[this.source]]);
        if (rows[0]?.released !== true) throw new Error();
      } catch (error) {
        errors.push(this.safeError(error, 'UNLOCK_FAILED'));
        return this.discard(errors);
      }
    }
    try { await this.wait(this.runner.release(), CLEANUP_WAIT_MS); }
    catch (error) {
      errors.push(this.safeError(error, 'CONNECTION_RELEASE_FAILED'));
      await this.discard(errors);
    }
  }

  /** 이미 분류한 오류는 유지하고, DB 드라이버의 원본 오류는 단계와 원인 코드만 담은 안전한 오류로 변환 */
  private safeError(error: unknown, reason: IngestionError['reason'], stage = this.stage): IngestionError {
    return error instanceof IngestionError ? error : new IngestionError(stage, reason);
  }
}

/** 수집 전용 연결을 생성하고, 중복 실행 방지 잠금을 실제로 보유한 DB 세션 조회 */
@Injectable()
export class IngestionLockService {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /** 수집, 실행 기록 정리 또는 종료 기록에 쓸 독립 연결 준비 */
  createConnection(queryWait?: number, source: IngestionSource = 'youthcenter'): IngestionConnection {
    return new IngestionConnection(this.dataSource.createQueryRunner(), queryWait, source);
  }

  /** 현재 이 연결(세션)이 실제로 잠금을 쥐고 있는지 DB 시스템 뷰로 확인 */
  async getOwner(runner: QueryRunner, source: IngestionSource = 'youthcenter'): Promise<IngestionRunOwner> {
    const owner = await this.findOwner(runner, true, source);
    if (!owner) throw new IngestionError('LOCK', 'ACQUIRE_FAILED');
    return owner;
  }

  /** 현재 DB와 고정 수집 키의 실제 보유 세션 조회. 세션 시작 시각은 원본 정밀도로 유지 */
  async findOwner(runner: QueryRunner, currentSessionOnly = false, source: IngestionSource = 'youthcenter'): Promise<IngestionRunOwner | null> {
    try {
      // pg_locks는 64비트 잠금 키를 상위 32비트(classid)와 하위 32비트(objid)로 쪼개서 저장함
      const rows: Omit<IngestionRunOwner, 'source'>[] = await runner.query(`
        SELECT activity.pid, activity.backend_start::text AS "backendStart"
        FROM pg_stat_activity activity
        JOIN pg_locks lock ON lock.pid = activity.pid
        WHERE ($2::boolean = false OR activity.pid = pg_backend_pid()) AND activity.datname = current_database()
          AND lock.locktype = 'advisory' AND lock.granted AND lock.mode = 'ExclusiveLock'
          AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND lock.classid = ($1::bigint >> 32)::oid
          AND lock.objid = ($1::bigint & 4294967295)::oid AND lock.objsubid = 1
      `, [ingestionLockKeys[source], currentSessionOnly]);
      if (rows.length === 0) return null;
      const owner = rows[0];
      if (rows.length !== 1 || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0
        || typeof owner.backendStart !== 'string' || !owner.backendStart.trim()) {
        throw new Error('잠금 소유 세션 확인 실패');
      }
      // JS Date 객체로 바꾸면 마이크로초 단위가 잘릴 수 있으므로 DB가 준 문자열 그대로 반환
      return { ...owner, source };
    } catch (error) {
      if (error instanceof IngestionError) throw error;
      throw new IngestionError('LOCK', 'ACQUIRE_FAILED');
    }
  }

  /** 전용 연결에서 잠금을 얻은 경우에만 주어진 작업을 실행하고 정리 */
  async runWithLock<T>(work: (runner: QueryRunner) => Promise<T>): Promise<IngestionLockResult<T>> {
    const connection = this.createConnection();
    const errors: unknown[] = [];
    try {
      await connection.connect();
      if (!await connection.tryLock()) return { status: 'ALREADY_RUNNING' };
      const value = await work(connection.runner);
      connection.check();
      return { status: 'COMPLETED', value };
    } catch (error) {
      errors.push(error);
      throw error;
    } finally {
      await connection.endTransaction(errors);
      await connection.close(errors);
      throwCollectedErrors(errors);
    }
  }
}
