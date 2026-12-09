import type { MigrationInterface, QueryRunner } from 'typeorm';
import {
  commonAgeV1, commonCodesV1, commonTextV1, normalizeCategoriesV1,
  normalizePolicyTitleV1, normalizeYouthConditionStatesV1,
} from '../../modules/ingestion/normalization/policy-common-v1';
import type { CommonRegion, ConditionStates, PolicySource } from '../../modules/ingestion/normalization/policy-common-v1';

/** 최초 이관에서 읽는 원문과 승인 컬럼. SQL 결과의 나머지 값은 검증 후 사용 */
interface MigrationPolicyRow extends Record<string, unknown> {
  id: string;
  source: string;
  title: string;
  raw_json: Record<string, unknown>;
  raw_snapshot: Record<string, unknown>;
}

/** MVP3 데이터와 쓰기 경로를 보존하면서 MVP4의 공통 저장 구조와 스냅샷별 값을 이관 */
export class AddCommonPolicyStorage1796770800000 implements MigrationInterface {
  /** 모든 구조 변경과 값 채우기를 같은 트랜잭션에서 적용 */
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error('공통 저장 구조는 트랜잭션 안에서 이관해야 합니다.');
    const options = runner.dataSource.options;
    const schema = runner.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');
    // 확장은 DB 전체에서 공유하고 각 격리 스키마의 인덱스는 public 연산자 클래스를 명시
    await runner.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await runner.query(`ALTER TABLE ${schema}.policies
      ADD COLUMN target_text text,
      ADD COLUMN categories text[] NOT NULL DEFAULT '{}',
      ADD COLUMN condition_states jsonb,
      ADD CONSTRAINT "CHK_policies_source" CHECK (source IN ('youthcenter', 'gov24')),
      ADD CONSTRAINT "CHK_policies_condition_states" CHECK (condition_states IS NULL OR (
        jsonb_typeof(condition_states) = 'object'
        AND condition_states ?& ARRAY['age','job','school','region']
        AND condition_states - 'age' - 'job' - 'school' - 'region' = '{}'::jsonb
        AND condition_states->'age' IN ('"KNOWN"'::jsonb, '"UNRESTRICTED"'::jsonb, '"UNKNOWN"'::jsonb)
        AND condition_states->'job' IN ('"KNOWN"'::jsonb, '"UNRESTRICTED"'::jsonb, '"UNKNOWN"'::jsonb)
        AND condition_states->'school' IN ('"KNOWN"'::jsonb, '"UNRESTRICTED"'::jsonb, '"UNKNOWN"'::jsonb)
        AND condition_states->'region' IN ('"KNOWN"'::jsonb, '"UNRESTRICTED"'::jsonb, '"UNKNOWN"'::jsonb)
      ))`);
    await runner.query(`ALTER TABLE ${schema}.source_policies
      ADD COLUMN normalized_title text,
      ADD COLUMN categories text[] NOT NULL DEFAULT '{}',
      ADD COLUMN duplicate_group_id uuid,
      ADD COLUMN duplicate_hidden boolean NOT NULL DEFAULT false,
      DROP CONSTRAINT "CHK_source_policies_source",
      ADD CONSTRAINT "CHK_source_policies_source" CHECK (source IN ('youthcenter','gov24')),
      ADD CONSTRAINT "CHK_source_policies_duplicate_hidden" CHECK (duplicate_group_id IS NOT NULL OR NOT duplicate_hidden),
      ADD CONSTRAINT "UQ_source_policies_group_id" UNIQUE (duplicate_group_id, id)`);
    await runner.query(`ALTER TABLE ${schema}.policy_reviews ADD COLUMN categories text[] NOT NULL DEFAULT '{}'`);
    for (const table of ['policies', 'source_policies', 'policy_reviews']) {
      await runner.query(`ALTER TABLE ${schema}.${table} ADD CONSTRAINT "CHK_${table}_categories" CHECK (
        categories <@ ARRAY['EMPLOYMENT','HOUSING','EDUCATION','WELFARE','CULTURE_ENVIRONMENT',
          'HEALTH','PARTICIPATION','ADMIN_SAFETY','AGRICULTURE','OTHER']::text[]
        AND coalesce(array_ndims(categories), 1) = 1 AND array_position(categories, NULL) IS NULL)`);
    }
    await runner.query(`CREATE INDEX "IDX_policies_categories" ON ${schema}.policies USING gin (categories)`);
    await runner.query(`CREATE INDEX "IDX_policy_reviews_categories" ON ${schema}.policy_reviews USING gin (categories)`);
    await runner.query(`CREATE INDEX "IDX_policies_source_registered" ON ${schema}.policies (source, source_registered_at DESC NULLS LAST, external_id, id)`);
    await runner.query(`CREATE INDEX "IDX_source_policies_normalized_title" ON ${schema}.source_policies (normalized_title) WHERE normalized_title <> ''`);
    await runner.query(`CREATE INDEX "IDX_source_policies_normalized_title_trgm" ON ${schema}.source_policies USING gin (normalized_title public.gin_trgm_ops) WHERE normalized_title <> ''`);

    await runner.query(`CREATE TABLE ${schema}.policy_duplicate_relations (
      id uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT "PK_policy_duplicate_relations" PRIMARY KEY,
      left_source_policy_id uuid NOT NULL, right_source_policy_id uuid NOT NULL,
      decision varchar(16) NOT NULL, is_candidate boolean NOT NULL, needs_review boolean NOT NULL,
      evidence jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, history jsonb NOT NULL DEFAULT '[]',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "FK_policy_duplicate_relations_left" FOREIGN KEY (left_source_policy_id) REFERENCES ${schema}.source_policies(id) ON DELETE RESTRICT,
      CONSTRAINT "FK_policy_duplicate_relations_right" FOREIGN KEY (right_source_policy_id) REFERENCES ${schema}.source_policies(id) ON DELETE RESTRICT,
      CONSTRAINT "CHK_policy_duplicate_relations_order" CHECK (left_source_policy_id < right_source_policy_id),
      CONSTRAINT "UQ_policy_duplicate_relations_pair" UNIQUE (left_source_policy_id, right_source_policy_id),
      CONSTRAINT "CHK_policy_duplicate_relations_decision" CHECK (decision IN ('UNDECIDED','SAME','DISTINCT','UNLINKED')),
      CONSTRAINT "CHK_policy_duplicate_relations_review" CHECK (decision <> 'UNDECIDED' OR needs_review = is_candidate),
      CONSTRAINT "CHK_policy_duplicate_relations_evidence" CHECK (jsonb_typeof(evidence) = 'object'),
      CONSTRAINT "CHK_policy_duplicate_relations_history" CHECK (jsonb_typeof(history) = 'array'),
      CONSTRAINT "CHK_policy_duplicate_relations_revision" CHECK (revision > 0)
    )`);
    for (const side of ['left', 'right']) {
      await runner.query(`CREATE INDEX "IDX_policy_duplicate_relations_${side}_decision" ON ${schema}.policy_duplicate_relations (${side}_source_policy_id, decision)`);
    }
    await runner.query(`CREATE TABLE ${schema}.policy_duplicate_groups (
      id uuid NOT NULL DEFAULT gen_random_uuid() CONSTRAINT "PK_policy_duplicate_groups" PRIMARY KEY,
      status varchar(16) NOT NULL, representative_source_policy_id uuid,
      pending_representative_content_hash char(64), revision integer NOT NULL DEFAULT 1,
      history jsonb NOT NULL DEFAULT '[]', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "CHK_policy_duplicate_groups_status" CHECK (
        (status = 'ACTIVE' AND representative_source_policy_id IS NOT NULL)
        OR (status = 'CLOSED' AND representative_source_policy_id IS NULL AND pending_representative_content_hash IS NULL)),
      CONSTRAINT "CHK_policy_duplicate_groups_hash" CHECK (pending_representative_content_hash IS NULL OR pending_representative_content_hash ~ '^[0-9a-f]{64}$'),
      CONSTRAINT "CHK_policy_duplicate_groups_revision" CHECK (revision > 0),
      CONSTRAINT "CHK_policy_duplicate_groups_history" CHECK (jsonb_typeof(history) = 'array'),
      CONSTRAINT "FK_policy_duplicate_groups_representative" FOREIGN KEY (id, representative_source_policy_id)
        REFERENCES ${schema}.source_policies(duplicate_group_id, id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
    )`);
    await runner.query(`ALTER TABLE ${schema}.source_policies ADD CONSTRAINT "FK_source_policies_duplicate_group"
      FOREIGN KEY (duplicate_group_id) REFERENCES ${schema}.policy_duplicate_groups(id) ON DELETE RESTRICT`);
    await runner.query(`CREATE TABLE ${schema}.ingestion_schedule_settings (
      source varchar(32) NOT NULL CONSTRAINT "PK_ingestion_schedule_settings" PRIMARY KEY,
      enabled boolean NOT NULL, hour smallint NOT NULL, minute smallint NOT NULL,
      revision integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(), updated_by varchar(64),
      CONSTRAINT "CHK_ingestion_schedule_settings_source" CHECK (source IN ('youthcenter','gov24')),
      CONSTRAINT "CHK_ingestion_schedule_settings_hour" CHECK (hour BETWEEN 0 AND 23),
      CONSTRAINT "CHK_ingestion_schedule_settings_minute" CHECK (minute BETWEEN 0 AND 59),
      CONSTRAINT "CHK_ingestion_schedule_settings_revision" CHECK (revision > 0)
    )`);
    await runner.query(`INSERT INTO ${schema}.ingestion_schedule_settings (source, enabled, hour, minute)
      VALUES ('youthcenter', false, 4, 0), ('gov24', false, 4, 0)`);
    await this.expandRunValidation(runner, schema);
    await this.backfill(runner, schema);
    // 이전 수집과 승인 쓰기는 새 필드를 아직 전달하지 않으므로 NOT NULL은 Step 2, 7~9에서 강제
    // 기존 조회수 컬럼과 인덱스도 Step 9의 읽기 전환까지 보존
  }

  /** 과거 JSONB를 갱신하지 않고 새 집계와 정부24 실패 기능명을 추가 허용 */
  private async expandRunValidation(runner: QueryRunner, schema: string): Promise<void> {
    await runner.query(`ALTER TABLE ${schema}.ingestion_runs
      DROP CONSTRAINT "CHK_ingestion_runs_source",
      ADD CONSTRAINT "CHK_ingestion_runs_source" CHECK (source IN ('youthcenter','gov24'))`);
    await runner.query(`DROP INDEX ${schema}."UQ_ingestion_runs_request_id"`);
    await runner.query(`CREATE UNIQUE INDEX "UQ_ingestion_runs_source_request_id" ON ${schema}.ingestion_runs (source, request_id) WHERE request_id IS NOT NULL`);
    // CHECK가 의존하는 함수를 교체한 뒤 기존 행도 새 정의로 다시 검증
    await runner.query(`ALTER TABLE ${schema}.ingestion_runs DROP CONSTRAINT "CHK_ingestion_runs_result_shape", DROP CONSTRAINT "CHK_ingestion_runs_failures_shape"`);
    await runner.query(`CREATE OR REPLACE FUNCTION ${schema}.ingestion_run_result_valid(value jsonb) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE AS $fn$
      DECLARE item jsonb; key text;
      BEGIN
        IF jsonb_typeof(value) IS DISTINCT FROM 'object'
          OR NOT value ?& ARRAY['counts','reviewCreatedCount','reviewSupersededCount']
          OR value - 'counts' - 'reviewCreatedCount' - 'reviewSupersededCount' - 'publicViewUpdatedCount' <> '{}'::jsonb
          OR jsonb_typeof(value->'counts') IS DISTINCT FROM 'object'
          OR NOT value->'counts' ?& ARRAY['NEW','CHANGED','UNCHANGED','MISSING']
          OR (value->'counts') - 'NEW' - 'CHANGED' - 'UNCHANGED' - 'MISSING' <> '{}'::jsonb
        THEN RETURN false; END IF;
        FOREACH key IN ARRAY ARRAY['NEW','CHANGED','UNCHANGED','MISSING'] LOOP
          item := value->'counts'->key;
          IF jsonb_typeof(item) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
          IF item::text::numeric < 0 OR item::text::numeric > 2147483647
            OR item::text::numeric <> trunc(item::text::numeric) THEN RETURN false; END IF;
        END LOOP;
        FOREACH key IN ARRAY ARRAY['reviewCreatedCount','reviewSupersededCount','publicViewUpdatedCount'] LOOP
          IF key = 'publicViewUpdatedCount' AND NOT value ? key THEN CONTINUE; END IF;
          item := value->key;
          IF jsonb_typeof(item) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
          IF item::text::numeric < 0 OR item::text::numeric > 2147483647
            OR item::text::numeric <> trunc(item::text::numeric) THEN RETURN false; END IF;
        END LOOP;
        RETURN true;
      END $fn$`);
    await runner.query(`CREATE OR REPLACE FUNCTION ${schema}.ingestion_run_failures_valid(value jsonb) RETURNS boolean
      LANGUAGE plpgsql IMMUTABLE AS $fn$
      DECLARE item jsonb;
      BEGIN
        IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
        FOR item IN SELECT jsonb_array_elements(value) LOOP
          IF jsonb_typeof(item) IS DISTINCT FROM 'object'
            OR NOT item ?& ARRAY['stage','reason']
            OR item - 'stage' - 'reason' - 'pageNum' - 'attempts' - 'httpStatus' - 'code' - 'endpoint' <> '{}'::jsonb
            OR jsonb_typeof(item->'stage') IS DISTINCT FROM 'string'
            OR item->>'stage' NOT IN ('LOCK','API','PAGE_VALIDATION','COLLECTION_VALIDATION','TRANSFORMATION','HASH','DATABASE','LOCK_RELEASE','LOG','COMPLETE','RUN_STATE')
            OR jsonb_typeof(item->'reason') IS DISTINCT FROM 'string'
            OR item->>'reason' !~ '^[A-Z][A-Z0-9_]{0,63}$'
          THEN RETURN false; END IF;
          IF item ? 'endpoint' AND (jsonb_typeof(item->'endpoint') IS DISTINCT FROM 'string'
            OR item->>'endpoint' NOT IN ('serviceList','serviceDetail','supportConditions')) THEN RETURN false; END IF;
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
      END $fn$`);
    await runner.query(`ALTER TABLE ${schema}.ingestion_runs
      ADD CONSTRAINT "CHK_ingestion_runs_result_shape" CHECK (result IS NULL OR ${schema}.ingestion_run_result_valid(result)),
      ADD CONSTRAINT "CHK_ingestion_runs_failures_shape" CHECK (${schema}.ingestion_run_failures_valid(failures))`);
  }

  /** 공개본, 최신 원본과 후보 각각의 스냅샷에서 값을 계산 */
  private async backfill(runner: QueryRunner, schema: string): Promise<void> {
    const regionRows: CommonRegion[] = await runner.query(`SELECT code, name, parent_code AS "parentCode", is_active AS "isActive" FROM ${schema}.regions`);
    const regions = new Map(regionRows.map((region) => [region.code, region]));
    const counts = { policies: 0, sourcePolicies: 0, reviews: 0, fallbackRows: 0,
      fallbackFields: {} as Record<string, number>, unknown: { age: 0, job: 0, school: 0, region: 0 } };
    for (const table of ['policies', 'source_policies', 'policy_reviews'] as const) {
      let cursor: string | null = null;
      while (true) {
        const rows: MigrationPolicyRow[] = table === 'policy_reviews'
          ? await runner.query(`SELECT r.*, s.source FROM ${schema}.policy_reviews r JOIN ${schema}.source_policies s ON s.id=r.source_policy_id WHERE ($1::uuid IS NULL OR r.id > $1) ORDER BY r.id LIMIT 200`, [cursor])
          : await runner.query(`SELECT * FROM ${schema}.${table} WHERE ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT 200`, [cursor]);
        if (!rows.length) break;
        const updates = rows.map((row) => {
          const source = row.source as PolicySource;
          const raw = (table === 'policy_reviews' ? row.raw_snapshot : row.raw_json) as Record<string, unknown>;
          // MVP3에는 온통청년만 존재. 예상 외 출처는 불완전한 조건값을 채우지 않고 전체 이관 중단
          if (source !== 'youthcenter') throw new Error('MVP3 이관 원본의 출처를 확인하세요.');
          let fallback = false;
          const approved = (field: string, column: string): unknown => {
            if (Object.hasOwn(raw, field)) return raw[field];
            fallback = true;
            counts.fallbackFields[field] = (counts.fallbackFields[field] ?? 0) + 1;
            return row[column];
          };
          const categories = normalizeCategoriesV1(source,
            table === 'policies' ? approved('lclsfNm', 'category') : raw.lclsfNm).categories;
          const update: Record<string, unknown> = { id: row.id, categories };
          if (table === 'source_policies') {
            update.normalized_title = normalizePolicyTitleV1(typeof raw.plcyNm === 'string' ? raw.plcyNm : row.title);
            counts.sourcePolicies++;
          } else if (table === 'policy_reviews') counts.reviews++;
          else {
            update.target_text = commonTextV1(approved('addAplyQlfcCndCn', 'extra_qualification'));
            const age = (field: string, column: string) => {
              const value = approved(field, column);
              return Object.hasOwn(raw, field) ? commonAgeV1(value) : typeof value === 'number' ? value : null;
            };
            const codes = (field: string, column: string) => {
              const value = approved(field, column);
              return Object.hasOwn(raw, field) ? commonCodesV1(value) : Array.isArray(value) && value.every((code): code is string => typeof code === 'string') ? value : null;
            };
            const states: ConditionStates = normalizeYouthConditionStatesV1({
              ageMin: age('sprtTrgtMinAge', 'age_min'), ageMax: age('sprtTrgtMaxAge', 'age_max'),
              jobCodes: codes('jobCd', 'job_codes'), schoolCodes: codes('schoolCd', 'school_codes'), regionCodes: codes('zipCd', 'region_codes'),
              texts: [approved('plcyExplnCn', 'description'), approved('plcySprtCn', 'benefit_text'),
                update.target_text, approved('ptcpPrpTrgtCn', 'participation_restriction')].filter((value): value is string => typeof value === 'string'),
            }, regions);
            update.condition_states = states;
            for (const key of ['age','job','school','region'] as const) if (states[key] === 'UNKNOWN') counts.unknown[key]++;
            counts.policies++;
            if (fallback) counts.fallbackRows++;
          }
          return update;
        });
        const extra = table === 'policies' ? ', target_text text, condition_states jsonb'
          : table === 'source_policies' ? ', normalized_title text' : '';
        const assignments = table === 'policies' ? ', target_text=v.target_text, condition_states=v.condition_states'
          : table === 'source_policies' ? ', normalized_title=v.normalized_title' : '';
        // 원문, 해시와 감사 시각은 갱신하지 않고 새 파생 컬럼만 묶음 저장
        await runner.query(`UPDATE ${schema}.${table} t SET categories=v.categories${assignments}
          FROM jsonb_to_recordset($1::jsonb) AS v(id uuid, categories text[]${extra}) WHERE t.id=v.id`, [JSON.stringify(updates)]);
        cursor = rows[rows.length - 1].id;
      }
    }
    runner.dataSource.logger.log('info', `MVP4 공통 값 이관 집계: ${JSON.stringify(counts)}`, runner);
    console.info(`MVP4 공통 값 이관 집계: ${JSON.stringify(counts)}`);
  }

  /** 새 기록을 삭제하는 역이관 대신 검증한 백업의 복원 절차 사용 */
  async down(): Promise<void> {
    throw new Error('공통 저장 구조의 역이관은 제공하지 않습니다. 전환 전 백업을 복원하세요.');
  }
}
