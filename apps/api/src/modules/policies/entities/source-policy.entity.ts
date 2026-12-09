import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';
import type { CollectionResult, JsonValue } from '@youth-kkultong/shared';
import type { CommonCategory } from '../../ingestion/normalization/policy-common-v1';

/** 공개 여부와 별개로 정책별 최신 수집 원본·실제 수집 시각·연속 누락 횟수를 보관한다. */
@Entity('source_policies')
@Unique('UQ_source_policies_source_external_id', ['source', 'externalId'])
@Check('CHK_source_policies_source', `"source" IN ('youthcenter', 'gov24')`)
@Unique('UQ_source_policies_group_id', ['duplicateGroupId', 'id'])
@Check('CHK_source_policies_duplicate_hidden', `"duplicate_group_id" IS NOT NULL OR NOT "duplicate_hidden"`)
@Index('IDX_source_policies_normalized_title', { synchronize: false })
@Index('IDX_source_policies_normalized_title_trgm', { synchronize: false })
@Check('CHK_source_policies_external_id', `"external_id" ~ '[^[:space:]]'`)
@Check('CHK_source_policies_title', `"title" ~ '[^[:space:]]'`)
@Check('CHK_source_policies_raw_json', `jsonb_typeof("raw_json") = 'object'`)
@Check('CHK_source_policies_content_hash', `"content_hash" ~ '^[0-9a-f]{64}$'`)
@Check('CHK_source_policies_view_count', `"view_count" IS NULL OR "view_count" >= 0`)
@Check('CHK_source_policies_missing_count', `"missing_count" >= 0`)
@Check('CHK_source_policies_collection_result', `"last_collection_result" IS NULL OR "last_collection_result" IN ('NEW', 'CHANGED', 'UNCHANGED', 'MISSING')`)
// 누락 목록: (missing_count DESC, id ASC) WHERE missing_count > 0.
// 부분·DESC 인덱스는 Step 4 Migration SQL에서 만들고 ORM 자동 변경에서는 제외한다.
@Index('IDX_source_policies_missing', { synchronize: false })
export class SourcePolicy {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_source_policies' })
  id!: string;

  // 공개 policies와는 UUID가 아닌 이 두 식별자로 대응한다. 미승인 신규는 공개본이 없을 수 있다.
  @Column({ type: 'varchar', length: 32 })
  source!: string;

  @Column({ name: 'external_id', type: 'varchar', length: 64 })
  externalId!: string;

  @Column({ type: 'text' })
  title!: string;

  // 기존 수집 쓰기는 Step 2에서 연결한 뒤 필수 제약 적용
  @Column({ name: 'normalized_title', type: 'text', nullable: true })
  normalizedTitle!: string | null;

  @Column({ type: 'text', array: true, default: () => "'{}'::text[]" })
  categories!: CommonCategory[];

  // 순환 관계의 지연 외래 키는 Migration에서 정의
  @Column({ name: 'duplicate_group_id', type: 'uuid', nullable: true })
  duplicateGroupId!: string | null;

  @Column({ name: 'duplicate_hidden', type: 'boolean', default: false })
  duplicateHidden!: boolean;

  @Column({ name: 'raw_json', type: 'jsonb' })
  rawJson!: Record<string, JsonValue>;

  @Column({ name: 'content_hash', type: 'char', length: 64 })
  contentHash!: string;

  @Column({ name: 'view_count', type: 'integer', nullable: true })
  viewCount!: number | null;

  // 이관 시각을 실제 수집 시각으로 쓰지 않는다. 이관 후 아직 관찰하지 않은 원본은 NULL이다.
  @Column({ name: 'first_collected_at', type: 'timestamptz', nullable: true })
  firstCollectedAt!: Date | null;

  @Column({ name: 'last_collected_at', type: 'timestamptz', nullable: true })
  lastCollectedAt!: Date | null;

  @Column({ name: 'last_collection_result', type: 'varchar', length: 16, nullable: true })
  lastCollectionResult!: CollectionResult | null;

  // 정상 전체 수집에서 빠진 횟수다. 실패한 실행과 날짜 변경만으로는 늘리지 않는다.
  @Column({ name: 'missing_count', type: 'integer', default: 0 })
  missingCount!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
