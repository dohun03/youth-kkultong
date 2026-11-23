import { Injectable } from '@nestjs/common';
import type {
  IngestionRunResult, IngestionRunStage, IngestionRunTrigger, SafeIngestionFailure,
} from '@youth-kkultong/shared';
import { ingestionRunResultSchema, safeIngestionFailureSchema } from '@youth-kkultong/shared';
import { In } from 'typeorm';
import type { EntityManager, UpdateQueryBuilder } from 'typeorm';
import { IngestionRun } from '../entities/ingestion-run.entity';

/** 수집 잠금을 소유한 PostgreSQL 세션의 식별 정보 */
export interface IngestionRunOwner {
  pid: number;
  /** pg_stat_activity.backend_start::text의 원본 값. 마이크로초 정밀도를 유지 */
  backendStart: string;
}

/** 허용된 상태의 실행 한 건을 갱신하지 못했음을 알리는 오류 */
export class IngestionRunStateConflictError extends Error {
  constructor() {
    super('수집 실행 상태가 이미 바뀌었거나 소유 세션이 일치하지 않습니다.');
    this.name = 'IngestionRunStateConflictError';
  }
}

/** 수집 한 번의 진행 상태를 `ingestion_runs` 테이블에 읽고 쓰는 DB 처리 코드 */
@Injectable()
export class IngestionRunRepository {
  /** 잠금 획득 뒤 접수 행 한 건을 생성 */
  async createAccepted(manager: EntityManager, input: {
    trigger: IngestionRunTrigger;
    requestId: string | null;
    requestedBy: string | null;
    owner: IngestionRunOwner;
  }): Promise<IngestionRun> {
    // DB가 생성한 UUID, 시각을 RETURNING으로 받아 추가 조회 없이 접수 행을 반환
    const inserted = await manager.getRepository(IngestionRun).createQueryBuilder().insert().values({
      source: 'youthcenter', trigger: input.trigger, requestId: input.requestId, requestedBy: input.requestedBy, ownerPid: input.owner.pid, ownerBackendStart: () => ':backendStart',
    }).setParameter('backendStart', input.owner.backendStart).returning('*').execute();
    const run = inserted.generatedMaps[0] as IngestionRun | undefined;
    if (!run) throw new IngestionRunStateConflictError();
    return run;
  }

  /** 실행 ID로 한 건 조회 */
  async findById(manager: EntityManager, id: string): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOneBy({ id });
  }

  /** 실행 여부 확인에 실패해도 별도로 조회 가능한 최근 기록 제공 */
  async findLatest(manager: EntityManager): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOne({
      where: { source: 'youthcenter' }, order: { acceptedAt: 'DESC', id: 'ASC' },
    });
  }

  /** 배타적 수집 잠금 안에서 복구 대상 행을 잠그고 종료 처리 이후의 최신 상태 조회 */
  async lockForRecovery(manager: EntityManager): Promise<{ run: IngestionRun; owner: IngestionRunOwner }[]> {
    const { entities, raw } = await manager.getRepository(IngestionRun).createQueryBuilder('run')
      .addSelect('run.owner_backend_start::text', 'recovery_backend_start')
      .where('run.source = :source', { source: 'youthcenter' })
      .andWhere("(run.status IN ('ACCEPTED', 'RUNNING') OR (run.status IN ('FAILED', 'INTERRUPTED') AND run.commitOutcome = 'UNKNOWN'))")
      .orderBy('run.id', 'ASC').setLock('pessimistic_write').getRawAndEntities();
    // 엔티티의 Date로 변환된 시각 대신 같은 SELECT의 원본 문자열로 소유 조건 검사
    return entities.map((run, index) => ({ run, owner: { pid: run.ownerPid, backendStart: raw[index].recovery_backend_start as string } }));
  }

  /** 이미 종료한 실행의 반영 불명만 해소하고 상태, 오류와 종료 시각 보존 */
  async resolveUnknown(manager: EntityManager, id: string, owner: IngestionRunOwner): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'NOT_COMMITTED', result: null, updatedAt: () => 'clock_timestamp()',
    }), id, owner, ['FAILED', 'INTERRUPTED'], 'UNKNOWN');
  }

  /** 종료 처리 동안 소유 세션이 일치하는 실행 행을 잠그고 최신 결과 조회 */
  async lockForFinish(manager: EntityManager, id: string, owner: IngestionRunOwner): Promise<IngestionRun> {
    const run = await manager.getRepository(IngestionRun).createQueryBuilder('run')
      .where('run.id = :id AND run.source = :source', { id, source: 'youthcenter' })
      .andWhere('run.ownerPid = :pid AND run.ownerBackendStart = :backendStart', owner)
      .setLock('pessimistic_write').getOne();
    if (!run || !['ACCEPTED', 'RUNNING'].includes(run.status)) throw new IngestionRunStateConflictError();
    return run;
  }

  /** 웹 요청 ID로 기존 접수 확인 */
  async findByRequestId(manager: EntityManager, requestId: string): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOneBy({ requestId });
  }

  /** 활성 행의 잠금 소유 세션 대조 */
  async findActiveByOwner(manager: EntityManager, owner: IngestionRunOwner): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).createQueryBuilder('run')
      .where('run.source = :source', { source: 'youthcenter' })
      .andWhere('run.status IN (:...statuses)', { statuses: ['ACCEPTED', 'RUNNING'] })
      .andWhere('run.ownerPid = :pid', { pid: owner.pid })
      .andWhere('run.ownerBackendStart = :backendStart', { backendStart: owner.backendStart })
      .getOne();
  }

  /** 접수된 실행을 실제 수집 시작 상태로 변경 */
  async markRunning(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      status: 'RUNNING', startedAt: () => 'now()', updatedAt: () => 'now()',
    }), id, owner, ['ACCEPTED']);
  }

  /** 실행 ID와 소유 DB 세션이 일치하고, 상태가 RUNNING인 행을 갱신 */
  async updateStage(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner,
    stage: IngestionRunStage
  ): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      stage, updatedAt: () => 'now()',
    }), id, owner, ['RUNNING']);
  }

  /** 저장 직전 COMMIT 결과를 확인 중인 상태로 변경 */
  async markCommitUnknown(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'UNKNOWN', stage: 'DATABASE', updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'NOT_COMMITTED');
  }

  /** 실제 롤백을 확인한 실행의 DB 미반영 상태 기록 */
  async markNotCommitted(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'NOT_COMMITTED', updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'UNKNOWN');
  }

  /** 정책 저장 트랜잭션 안에서 DB 확정 건수와 수집 시각을 함께 기록 */
  async saveCommittedResult(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner,
    result: IngestionRunResult,
    collectedAt: Date
  ): Promise<void> {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('수집 확정 결과에는 진행 중인 트랜잭션 관리자가 필요합니다.');
    }
    const safeResult = ingestionRunResultSchema.parse(result);
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'COMMITTED', result: safeResult, collectedAt, updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'UNKNOWN');
  }

  /** 정상 종료를 확정된 반영 증거가 있는 실행에만 기록 */
  async markSuccess(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      status: 'SUCCESS', stage: 'COMPLETE', finishedAt: () => 'now()', updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'COMMITTED');
  }

  /** 관측한 오류를 기록하며 이미 확정된 DB 결과는 보존 */
  async markFailed(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner,
    stage: IngestionRunStage,
    failures: SafeIngestionFailure[]
  ): Promise<void> {
    const safeFailures = this.requireFailures(failures);
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      status: 'FAILED', stage, failures: safeFailures,
      finishedAt: () => 'now()', updatedAt: () => 'now()',
    }), id, owner, ['ACCEPTED', 'RUNNING']);
  }

  /** 배타적 잠금으로 종료를 확인한 이전 실행을 중단 처리하고 원자적 반영 증거 보존 */
  async markInterrupted(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner,
    failures: SafeIngestionFailure[]
  ): Promise<void> {
    const safeFailures = this.requireFailures(failures);
    await this.updateOne(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      status: 'INTERRUPTED', stage: 'RUN_STATE', failures: safeFailures, updatedAt: () => 'clock_timestamp()',
      commitOutcome: () => "CASE WHEN commit_outcome = 'COMMITTED' THEN 'COMMITTED' ELSE 'NOT_COMMITTED' END",
    }), id, owner, ['ACCEPTED', 'RUNNING']);
  }

  /** 원본 오류와 추가 필드를 거부하고 허용된 실패 정보만 저장 */
  private requireFailures(failures: SafeIngestionFailure[]): SafeIngestionFailure[] {
    if (failures.length === 0) throw new Error('종료 실패 정보가 필요합니다.');
    return failures.map((failure) => {
      const parsed = safeIngestionFailureSchema.safeParse(failure);
      if (!parsed.success) throw new Error('허용되지 않은 수집 실패 정보입니다.');
      return parsed.data;
    });
  }

  /** 조건부 갱신 결과가 정확히 한 행인지 확인 */
  private async updateOne(
    query: UpdateQueryBuilder<IngestionRun>,
    id: string,
    owner: IngestionRunOwner,
    statuses: IngestionRun['status'][],
    outcome?: IngestionRun['commitOutcome']
  ): Promise<void> {
    // 실행 ID, 잠금 소유 세션과 허용된 이전 상태를 한 UPDATE의 조건으로 검사
    query.where({ id, source: 'youthcenter', ownerPid: owner.pid, status: In(statuses) })
      .andWhere('owner_backend_start = :backendStart', { backendStart: owner.backendStart });
    if (outcome) query.andWhere('commit_outcome = :outcome', { outcome });
    const result = await query.execute();
    if (result.affected !== 1) throw new IngestionRunStateConflictError();
  }
}
