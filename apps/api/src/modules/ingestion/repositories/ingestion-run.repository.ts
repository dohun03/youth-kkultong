import { Injectable } from '@nestjs/common';
import type {
  IngestionRunResult, IngestionRunStage, IngestionRunTrigger, IngestionSource, SafeIngestionFailure,
} from '@youth-kkultong/shared';
import { ingestionRunResultSchema, safeIngestionFailureSchema } from '@youth-kkultong/shared';
import { In } from 'typeorm';
import type { EntityManager, UpdateQueryBuilder } from 'typeorm';
import { IngestionRun } from '../entities/ingestion-run.entity';

/** 수집 잠금을 소유한 PostgreSQL 세션의 식별 정보 */
export interface IngestionRunOwner {
  source: IngestionSource;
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
  /** 새 수집 요청과 잠금을 보유한 DB 세션 정보를 ACCEPTED 상태의 실행 기록으로 저장 */
  async createAccepted(manager: EntityManager, input: {
    trigger: IngestionRunTrigger;
    requestId: string | null;
    requestedBy: string | null;
    owner: IngestionRunOwner;
  }): Promise<IngestionRun> {
    // DB가 생성한 UUID, 시각을 RETURNING으로 받아 추가 조회 없이 접수 행을 반환
    const inserted = await manager.getRepository(IngestionRun).createQueryBuilder().insert().values({
      source: input.owner.source, trigger: input.trigger, requestId: input.requestId, requestedBy: input.requestedBy,
      ownerPid: input.owner.pid, ownerBackendStart: () => ':backendStart',
    }).setParameter('backendStart', input.owner.backendStart).returning('*').execute();
    const run = inserted.generatedMaps[0] as IngestionRun | undefined;
    if (!run) throw new IngestionRunStateConflictError();
    return run;
  }

  /** 실행 ID로 한 건 조회 */
  async findById(manager: EntityManager, id: string): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOneBy({ id });
  }

  /** 해당 출처의 실행 기록을 접수 시각 내림차순으로 정렬해 가장 최근 실행 한 건 조회 */
  async findLatest(manager: EntityManager, source: IngestionSource = 'youthcenter'): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOne({
      where: { source }, order: { acceptedAt: 'DESC', id: 'ASC' },
    });
  }

  /** 정상 종료/커밋을 모두 만족하는 마지막 실행 조회 */
  async findLastSuccessful(manager: EntityManager, source: IngestionSource = 'youthcenter'): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOne({
      where: { source, status: 'SUCCESS', commitOutcome: 'COMMITTED' },
      order: { finishedAt: 'DESC', id: 'ASC' },
    });
  }

  /** 읽기 전용 트랜잭션에서 같은 시점의 전체 건수 + 목록 조회 */
  async findPage(manager: EntityManager, page: number, limit: number, source: IngestionSource = 'youthcenter'): Promise<{ items: IngestionRun[]; total: number }> {
    const repository = manager.getRepository(IngestionRun);
    const total = await repository.countBy({ source });
    const items = await repository.find({
      where: { source },
      order: { acceptedAt: 'DESC', id: 'ASC' },
      skip: (page - 1) * limit, take: limit,
    });
    return { items, total };
  }

  /** 미완료 및 미커밋한 실패 실행을 조회하고 행 잠금 획득 */
  async lockForRecovery(manager: EntityManager, source: IngestionSource = 'youthcenter'): Promise<{ run: IngestionRun; owner: IngestionRunOwner }[]> {
    const { entities, raw } = await manager.getRepository(IngestionRun).createQueryBuilder('run')
      .addSelect('run.owner_backend_start::text', 'recovery_backend_start')
      .where('run.source = :source', { source })
      .andWhere("(run.status IN ('ACCEPTED', 'RUNNING') OR (run.status IN ('FAILED', 'INTERRUPTED') AND run.commitOutcome = 'UNKNOWN'))")
      .orderBy('run.id', 'ASC').setLock('pessimistic_write').getRawAndEntities();

    // 엔티티의 Date로 변환된 시각 대신 같은 SELECT의 원본 문자열로 소유 조건 검사
    return entities.map((run, index) => ({ run, owner: { source, pid: run.ownerPid, backendStart: raw[index].recovery_backend_start as string } }));
  }

  /** 실패하거나 중단된 실행의 UNKNOWN을 NOT_COMMITTED로 확정하고 기존 종료 상태와 실패 내역 보존 */
  async resolveUnknown(manager: EntityManager, id: string, owner: IngestionRunOwner): Promise<void> {
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'NOT_COMMITTED', result: null, updatedAt: () => 'clock_timestamp()',
    }), id, owner, ['FAILED', 'INTERRUPTED'], 'UNKNOWN');
  }

  /** 종료 처리 동안 소유 세션이 일치하는 실행 행을 잠그고 최신 결과 조회 */
  async lockForFinish(manager: EntityManager, id: string, owner: IngestionRunOwner): Promise<IngestionRun> {
    const run = await manager.getRepository(IngestionRun).createQueryBuilder('run')
      .where('run.id = :id AND run.source = :source', { id, source: owner.source })
      .andWhere('run.ownerPid = :pid AND run.ownerBackendStart = :backendStart', owner)
      .setLock('pessimistic_write').getOne();

    if (!run || !['ACCEPTED', 'RUNNING'].includes(run.status)) throw new IngestionRunStateConflictError();
    return run;
  }

  /** 웹 요청 ID로 기존 접수 확인 */
  async findByRequestId(manager: EntityManager, requestId: string, source: IngestionSource = 'youthcenter'): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).findOneBy({ source, requestId });
  }

  /** 잠금 소유자의 프로세스 번호와 세션 시작 시각이 모두 일치하는 접수 또는 실행 중 기록 조회 */
  async findActiveByOwner(manager: EntityManager, owner: IngestionRunOwner): Promise<IngestionRun | null> {
    return manager.getRepository(IngestionRun).createQueryBuilder('run')
      .where('run.source = :source', { source: owner.source })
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
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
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
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      stage, updatedAt: () => 'now()',
    }), id, owner, ['RUNNING']);
  }

  /** 정책 저장 시작 전에 반영 상태를 UNKNOWN으로 바꿔, 저장 중 연결이 끊겨도 후속 실행 기록 정리에서 확인할 대상으로 표시 */
  async markCommitUnknown(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'UNKNOWN', stage: 'DATABASE', updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'NOT_COMMITTED');
  }

  /** 실제 롤백을 확인한 실행의 DB 미반영 상태 기록 */
  async markNotCommitted(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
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
    // 정책 데이터와 이 실행 결과가 같은 트랜잭션에서 함께 커밋되도록 결과 형식을 확인한 뒤 기록
    const safeResult = ingestionRunResultSchema.parse(result);
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      commitOutcome: 'COMMITTED', result: safeResult, collectedAt, updatedAt: () => 'now()',
    }), id, owner, ['RUNNING'], 'UNKNOWN');
  }

  /** 정책 저장이 COMMITTED로 확인된 실행을 SUCCESS로 바꾸고 완료 단계와 종료 시각 기록 */
  async markSuccess(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner
  ): Promise<void> {
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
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
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
      status: 'FAILED', stage, failures: safeFailures,
      finishedAt: () => 'now()', updatedAt: () => 'now()',
    }), id, owner, ['ACCEPTED', 'RUNNING']);
  }

  /** 이전 프로세스가 종료 기록을 남기지 못하고 멈춘 경우 INTERRUPTED로 정리하고, 이미 확정된 정책 저장 결과 보존 */
  async markInterrupted(
    manager: EntityManager,
    id: string,
    owner: IngestionRunOwner,
    failures: SafeIngestionFailure[]
  ): Promise<void> {
    const safeFailures = this.requireFailures(failures);
    await this.updateOwnedRun(manager.getRepository(IngestionRun).createQueryBuilder().update().set({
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

  /** 실행 ID, 잠금 소유자, 기존 상태가 모두 맞는 한 행만 수정하고 조건이 달라졌으면 상태 충돌 오류 발생 */
  private async updateOwnedRun(
    query: UpdateQueryBuilder<IngestionRun>,
    id: string,
    owner: IngestionRunOwner,
    statuses: IngestionRun['status'][],
    outcome?: IngestionRun['commitOutcome']
  ): Promise<void> {
    // 실행 ID, 잠금 소유 세션과 허용된 이전 상태를 한 UPDATE의 조건으로 검사
    query.where({ id, source: owner.source, ownerPid: owner.pid, status: In(statuses) })
      .andWhere('owner_backend_start = :backendStart', { backendStart: owner.backendStart });
    if (outcome) query.andWhere('commit_outcome = :outcome', { outcome });
    const result = await query.execute();
    if (result.affected !== 1) throw new IngestionRunStateConflictError();
  }
}
