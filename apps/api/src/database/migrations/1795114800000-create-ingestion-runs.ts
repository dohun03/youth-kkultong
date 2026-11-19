import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 수집 실행 요약과 DB 반영 증거를 보관하는 테이블 생성 */
export class CreateIngestionRuns1795114800000 implements MigrationInterface {
  /** 실행 기록의 검증 함수, 테이블과 인덱스를 생성 */
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error('수집 실행 테이블은 트랜잭션 안에서 생성해야 합니다.');
    const options = queryRunner.dataSource.options;
    const schema = queryRunner.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');

    // CHECK에서 JSON 배열의 각 항목과 필수 키를 검사할 수 있도록 스키마 내부 함수를 사용
    await queryRunner.query(`
      CREATE FUNCTION ${schema}.ingestion_run_result_valid(value jsonb) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE AS $fn$
      DECLARE item jsonb; key text;
      BEGIN
        IF jsonb_typeof(value) IS DISTINCT FROM 'object'
          OR NOT value ?& ARRAY['counts', 'reviewCreatedCount', 'reviewSupersededCount', 'publicViewUpdatedCount']
          OR value - 'counts' - 'reviewCreatedCount' - 'reviewSupersededCount' - 'publicViewUpdatedCount' <> '{}'::jsonb
          OR jsonb_typeof(value->'counts') IS DISTINCT FROM 'object'
          OR NOT value->'counts' ?& ARRAY['NEW', 'CHANGED', 'UNCHANGED', 'MISSING']
          OR (value->'counts') - 'NEW' - 'CHANGED' - 'UNCHANGED' - 'MISSING' <> '{}'::jsonb
        THEN RETURN false; END IF;
        FOREACH key IN ARRAY ARRAY['NEW', 'CHANGED', 'UNCHANGED', 'MISSING'] LOOP
          item := value->'counts'->key;
          IF jsonb_typeof(item) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
          IF item::text::numeric < 0 OR item::text::numeric > 2147483647
            OR item::text::numeric <> trunc(item::text::numeric) THEN RETURN false; END IF;
        END LOOP;
        FOREACH key IN ARRAY ARRAY['reviewCreatedCount', 'reviewSupersededCount', 'publicViewUpdatedCount'] LOOP
          item := value->key;
          IF jsonb_typeof(item) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
          IF item::text::numeric < 0 OR item::text::numeric > 2147483647
            OR item::text::numeric <> trunc(item::text::numeric) THEN RETURN false; END IF;
        END LOOP;
        RETURN true;
      END $fn$
    `);
    await queryRunner.query(`
      CREATE FUNCTION ${schema}.ingestion_run_failures_valid(value jsonb) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE AS $fn$
      DECLARE item jsonb;
      BEGIN
        IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
        FOR item IN SELECT jsonb_array_elements(value) LOOP
          IF jsonb_typeof(item) IS DISTINCT FROM 'object'
            OR NOT item ?& ARRAY['stage', 'reason']
            OR item - 'stage' - 'reason' - 'pageNum' - 'attempts' - 'httpStatus' - 'code' <> '{}'::jsonb
            OR jsonb_typeof(item->'stage') IS DISTINCT FROM 'string'
            OR item->>'stage' NOT IN ('LOCK', 'API', 'PAGE_VALIDATION', 'COLLECTION_VALIDATION', 'TRANSFORMATION', 'HASH', 'DATABASE', 'LOCK_RELEASE', 'LOG', 'COMPLETE', 'RUN_STATE')
            OR jsonb_typeof(item->'reason') IS DISTINCT FROM 'string'
            OR item->>'reason' !~ '^[A-Z][A-Z0-9_]{0,63}$'
          THEN RETURN false; END IF;
          IF item ? 'pageNum' AND (jsonb_typeof(item->'pageNum') IS DISTINCT FROM 'number'
            OR item->>'pageNum' !~ '^[0-9]+$' OR (item->>'pageNum')::numeric < 1) THEN RETURN false; END IF;
          IF item ? 'attempts' AND (jsonb_typeof(item->'attempts') IS DISTINCT FROM 'number'
            OR item->>'attempts' !~ '^[0-9]+$') THEN RETURN false; END IF;
          IF item ? 'httpStatus' AND (jsonb_typeof(item->'httpStatus') IS DISTINCT FROM 'number'
            OR item->>'httpStatus' !~ '^[0-9]+$' OR (item->>'httpStatus')::numeric NOT BETWEEN 100 AND 599) THEN RETURN false; END IF;
          IF item ? 'code' AND (jsonb_typeof(item->'code') IS DISTINCT FROM 'string'
            OR item->>'code' !~ '^[0-9A-Z]{5}$') THEN RETURN false; END IF;
        END LOOP;
        RETURN true;
      END $fn$
    `);

    // 상태와 반영 결과는 서로 독립적으로 저장하며, DB 확정값에만 집계를 허용
    await queryRunner.query(`
      CREATE TABLE ${schema}."ingestion_runs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "source" varchar(32) NOT NULL,
        "trigger" varchar(8) NOT NULL,
        "request_id" uuid,
        "requested_by" varchar(64),
        "status" varchar(16) NOT NULL DEFAULT 'ACCEPTED',
        "stage" varchar(32) NOT NULL DEFAULT 'LOCK',
        "commit_outcome" varchar(16) NOT NULL DEFAULT 'NOT_COMMITTED',
        "result" jsonb,
        "failures" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "owner_pid" integer NOT NULL,
        "owner_backend_start" timestamptz NOT NULL,
        "accepted_at" timestamptz NOT NULL DEFAULT now(),
        "started_at" timestamptz,
        "collected_at" timestamptz,
        "finished_at" timestamptz,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ingestion_runs" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_ingestion_runs_source" CHECK ("source" = 'youthcenter'),
        CONSTRAINT "CHK_ingestion_runs_trigger" CHECK ("trigger" IN ('WEB', 'CLI', 'CRON')),
        CONSTRAINT "CHK_ingestion_runs_status" CHECK ("status" IN ('ACCEPTED', 'RUNNING', 'SUCCESS', 'FAILED', 'INTERRUPTED')),
        CONSTRAINT "CHK_ingestion_runs_stage" CHECK (
          "stage" IN (
            'LOCK', 'API', 'PAGE_VALIDATION', 'COLLECTION_VALIDATION',
            'TRANSFORMATION', 'HASH', 'DATABASE', 'LOCK_RELEASE',
            'LOG', 'COMPLETE', 'RUN_STATE'
          )
        ),
        CONSTRAINT "CHK_ingestion_runs_commit_outcome" CHECK ("commit_outcome" IN ('NOT_COMMITTED', 'COMMITTED', 'UNKNOWN')),
        CONSTRAINT "CHK_ingestion_runs_web_request" CHECK (
          ("trigger" = 'WEB'
            AND "request_id" IS NOT NULL
            AND "requested_by" IS NOT NULL
            AND "requested_by" ~ '^[^[:space:]]+$')
          OR ("trigger" <> 'WEB'
            AND "request_id" IS NULL
            AND "requested_by" IS NULL)
        ),
        CONSTRAINT "CHK_ingestion_runs_owner_pid" CHECK ("owner_pid" > 0),
        CONSTRAINT "CHK_ingestion_runs_times" CHECK (
          "updated_at" >= "accepted_at"
          AND ("started_at" IS NULL OR "started_at" >= "accepted_at")
          AND ("finished_at" IS NULL
            OR "finished_at" >= COALESCE("started_at", "accepted_at"))
          AND ("collected_at" IS NULL
            OR ("started_at" IS NOT NULL AND "collected_at" >= "started_at"))
        ),
        CONSTRAINT "CHK_ingestion_runs_state_fields" CHECK (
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
        ),
        CONSTRAINT "CHK_ingestion_runs_result_presence" CHECK (
          ("commit_outcome" = 'COMMITTED'
            AND "result" IS NOT NULL AND "collected_at" IS NOT NULL)
          OR ("commit_outcome" <> 'COMMITTED'
            AND "result" IS NULL AND "collected_at" IS NULL)
        ),
        CONSTRAINT "CHK_ingestion_runs_result_shape" CHECK ("result" IS NULL OR ${schema}.ingestion_run_result_valid("result")),
        CONSTRAINT "CHK_ingestion_runs_failures_shape" CHECK (${schema}.ingestion_run_failures_valid("failures")),
        CONSTRAINT "CHK_ingestion_runs_failure_state" CHECK (
          ("status" = 'SUCCESS' AND "failures" = '[]'::jsonb)
          OR ("status" IN ('FAILED', 'INTERRUPTED')
            AND jsonb_array_length("failures") > 0)
          OR "status" IN ('ACCEPTED', 'RUNNING')
        )
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_ingestion_runs_request_id" ON ${schema}."ingestion_runs" ("request_id")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_ingestion_runs_active_source" ON ${schema}."ingestion_runs" ("source") WHERE "status" IN ('ACCEPTED', 'RUNNING')`);
    await queryRunner.query(`CREATE INDEX "IDX_ingestion_runs_source_accepted" ON ${schema}."ingestion_runs" ("source", "accepted_at" DESC, "id" ASC)`);
    await queryRunner.query(`CREATE INDEX "IDX_ingestion_runs_last_success" ON ${schema}."ingestion_runs" ("source", "finished_at" DESC, "id" ASC) WHERE "status" = 'SUCCESS' AND "commit_outcome" = 'COMMITTED'`);
  }

  /** 실행 이력이 있을 때 역이관으로 삭제되지 않도록 차단 */
  async down(): Promise<void> {
    throw new Error('수집 실행 이력을 삭제하는 역이관은 제공하지 않습니다. 백업 복원 절차를 사용하세요.');
  }
}
