import { Check, Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type {
  IngestionCommitOutcome, IngestionRunResult, IngestionRunStage,
  IngestionRunStatus, IngestionRunTrigger, IngestionSource, SafeIngestionFailure,
} from '@youth-kkultong/shared';

/** 실행 한 건의 상태와 DB 반영 증거를 보관 */
@Entity('ingestion_runs')
// 각 컬럼의 Check 조건
@Check('CHK_ingestion_runs_source', `"source" IN ('youthcenter', 'gov24')`)
@Check('CHK_ingestion_runs_trigger', `"trigger" IN ('WEB', 'CLI', 'CRON')`)
@Check('CHK_ingestion_runs_status', `"status" IN ('ACCEPTED', 'RUNNING', 'SUCCESS', 'FAILED', 'INTERRUPTED')`)
@Check('CHK_ingestion_runs_stage', `
  "stage" IN (
    'LOCK', 'API', 'PAGE_VALIDATION', 'COLLECTION_VALIDATION',
    'TRANSFORMATION', 'HASH', 'DATABASE', 'LOCK_RELEASE',
    'LOG', 'COMPLETE', 'RUN_STATE'
  )
`)
@Check('CHK_ingestion_runs_commit_outcome', `"commit_outcome" IN ('NOT_COMMITTED', 'COMMITTED', 'UNKNOWN')`)
// 웹 요청에만 중복 접수 방지 ID와 요청한 관리자를 기록
@Check('CHK_ingestion_runs_web_request', `
  ("trigger" = 'WEB'
    AND "request_id" IS NOT NULL
    AND "requested_by" IS NOT NULL
    AND "requested_by" ~ '^[^[:space:]]+$')
  OR ("trigger" <> 'WEB'
    AND "request_id" IS NULL
    AND "requested_by" IS NULL)
`)
@Check('CHK_ingestion_runs_owner_pid', `"owner_pid" > 0`)
// 실제로 존재하는 시각만 비교. 접수 전 실패에는 시작 시각이 없을 수 있다.
@Check('CHK_ingestion_runs_times', `
  "updated_at" >= "accepted_at"
  AND ("started_at" IS NULL OR "started_at" >= "accepted_at")
  AND ("finished_at" IS NULL OR "finished_at" >= COALESCE("started_at", "accepted_at"))
  AND ("collected_at" IS NULL
    OR ("started_at" IS NOT NULL AND "collected_at" >= "started_at"))
`)
// 실행 상태와 실제 시작·종료 시각을 함께 검사한다.
@Check('CHK_ingestion_runs_state_fields', `
  ("status" = 'ACCEPTED'
    AND "started_at" IS NULL AND "finished_at" IS NULL
    AND "commit_outcome" = 'NOT_COMMITTED')
  OR ("status" = 'RUNNING'
    AND "started_at" IS NOT NULL AND "finished_at" IS NULL)
  OR ("status" = 'SUCCESS'
    AND "started_at" IS NOT NULL AND "finished_at" IS NOT NULL
    AND "commit_outcome" = 'COMMITTED')
  OR ("status" = 'FAILED' AND "finished_at" IS NOT NULL)
  OR ("status" = 'INTERRUPTED' AND "finished_at" IS NULL)
`)
// DB 확정 증거가 있는 실행에만 집계와 수집 시각이 함께 존재한다.
@Check('CHK_ingestion_runs_result_presence', `
  ("commit_outcome" = 'COMMITTED'
    AND "result" IS NOT NULL AND "collected_at" IS NOT NULL)
  OR ("commit_outcome" <> 'COMMITTED'
    AND "result" IS NULL AND "collected_at" IS NULL)
`)
@Check('CHK_ingestion_runs_result_shape', `"result" IS NULL OR ingestion_run_result_valid("result")`)
@Check('CHK_ingestion_runs_failures_shape', `ingestion_run_failures_valid("failures")`)
@Check('CHK_ingestion_runs_failure_state', `
  ("status" = 'SUCCESS' AND "failures" = '[]'::jsonb)
  OR ("status" IN ('FAILED', 'INTERRUPTED') AND jsonb_array_length("failures") > 0)
  OR "status" IN ('ACCEPTED', 'RUNNING')
`)
// 유니크: 활성 실행은 출처당 한 건
@Index('UQ_ingestion_runs_active_source', ['source'], {
  unique: true,
  where: `"status" IN ('ACCEPTED', 'RUNNING')`,
})
// 유니크: 웹 요청 ID는 재접수 시 같은 실행을 찾는 고유 키
@Index('UQ_ingestion_runs_source_request_id', ['source', 'requestId'], { unique: true, where: '"request_id" IS NOT NULL' })
// 인덱스: 실행 목록의 대상 컬럼
@Index('IDX_ingestion_runs_source_accepted', ['source', 'acceptedAt', 'id'])
// 인덱스: 마지막 정상 실행의 대상 컬럼과 조건
@Index('IDX_ingestion_runs_last_success', ['source', 'finishedAt', 'id'], {
  where: `"status" = 'SUCCESS' AND "commit_outcome" = 'COMMITTED'`,
})
export class IngestionRun {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_ingestion_runs' })
  id!: string;

  @Column({ type: 'varchar', length: 32 })
  source!: IngestionSource;

  @Column({ type: 'varchar', length: 8 })
  trigger!: IngestionRunTrigger;

  // 웹 요청의 중복 접수를 막는 ID
  @Column({ name: 'request_id', type: 'uuid', nullable: true })
  requestId!: string | null;

  // 웹 수집을 요청한 관리자 식별자
  @Column({ name: 'requested_by', type: 'varchar', length: 64, nullable: true })
  requestedBy!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'ACCEPTED' })
  status!: IngestionRunStatus;

  @Column({ type: 'varchar', length: 32, default: 'LOCK' })
  stage!: IngestionRunStage;

  @Column({ name: 'commit_outcome', type: 'varchar', length: 16, default: 'NOT_COMMITTED' })
  commitOutcome!: IngestionCommitOutcome;

  @Column({ type: 'jsonb', nullable: true })
  result!: (IngestionRunResult & { publicViewUpdatedCount?: number }) | null;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  failures!: SafeIngestionFailure[];

  // 수집 잠금을 보유한 DB 세션의 PID
  @Column({ name: 'owner_pid', type: 'integer' })
  ownerPid!: number;

  // PID가 재사용됐는지 구분하는 DB 세션 시작 시각
  @Column({ name: 'owner_backend_start', type: 'timestamptz' })
  ownerBackendStart!: Date;

  // 수집 실행 접수를 DB에 확정한 시각
  @Column({ name: 'accepted_at', type: 'timestamptz', default: () => 'now()' })
  acceptedAt!: Date;

  // 실제 수집 작업을 시작한 시각
  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt!: Date | null;

  // 전체 검증과 변환을 마친 시각. DB 반영 증거와 함께 저장
  @Column({ name: 'collected_at', type: 'timestamptz', nullable: true })
  collectedAt!: Date | null;

  // 종료한 시각
  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  // 상태 갱신 또는 중단 확인 시각
  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}
