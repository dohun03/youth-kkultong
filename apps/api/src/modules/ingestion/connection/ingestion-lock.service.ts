import { Inject, Injectable } from '@nestjs/common';
import type { IngestionSource } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import { IngestionError } from '../errors/ingestion-error';
import type { IngestionRunOwner } from '../repositories/ingestion-run.repository';
import { IngestionConnection, ingestionLockKeys, throwCollectedErrors } from './ingestion-connection';
import type { IngestionConnectionOptions } from './ingestion-connection';

/** 실행이 끝났거나 같은 출처의 실행이 선점한 결과 */
export type IngestionLockResult<T> = { status: 'COMPLETED'; value: T } | { status: 'ALREADY_RUNNING' };

/** 수집 전용 연결을 생성하고, 중복 실행 방지 잠금을 실제로 보유한 DB 세션 조회 */
@Injectable()
export class IngestionLockService {
  constructor(@Inject(DataSource) private readonly dataSource: DataSource) {}

  /** 수집, 실행 기록 정리 또는 종료 기록에 쓸 독립 연결 준비 */
  createConnection(options?: IngestionConnectionOptions): IngestionConnection {
    return new IngestionConnection(this.dataSource.createQueryRunner(), options);
  }

  /** 현재 이 연결(세션)이 실제로 잠금을 쥐고 있는지 DB 시스템 뷰로 확인 */
  async getOwner(runner: QueryRunner, source: IngestionSource = 'youthcenter'): Promise<IngestionRunOwner> {
    const owner = await this.findOwner(runner, source, 'CURRENT_SESSION');
    if (!owner) throw new IngestionError('LOCK', 'ACQUIRE_FAILED');
    return owner;
  }

  /** 현재 DB와 고정 수집 키의 실제 보유 세션 조회. 세션 시작 시각은 원본 정밀도로 유지 */
  async findOwner(
    runner: QueryRunner,
    source: IngestionSource,
    scope: 'ANY_SESSION' | 'CURRENT_SESSION' = 'ANY_SESSION',
  ): Promise<IngestionRunOwner | null> {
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
      `, [ingestionLockKeys[source], scope === 'CURRENT_SESSION']);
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
