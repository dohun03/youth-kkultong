import { Check, Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import type { PolicySource } from '../normalization/policy-common-v1';

/** 출처별 한국 시간 예약 설정과 변경 버전을 보관 */
@Entity('ingestion_schedule_settings')
@Check('CHK_ingestion_schedule_settings_source', "source IN ('youthcenter','gov24')")
@Check('CHK_ingestion_schedule_settings_hour', 'hour BETWEEN 0 AND 23')
@Check('CHK_ingestion_schedule_settings_minute', 'minute BETWEEN 0 AND 59')
@Check('CHK_ingestion_schedule_settings_revision', 'revision > 0')
export class IngestionScheduleSetting {
  @PrimaryColumn({ type: 'varchar', length: 32, primaryKeyConstraintName: 'PK_ingestion_schedule_settings' })
  source!: PolicySource;

  @Column({ type: 'boolean' })
  enabled!: boolean;

  @Column({ type: 'smallint' })
  hour!: number;

  @Column({ type: 'smallint' })
  minute!: number;

  @Column({ type: 'integer', default: 1 })
  revision!: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'updated_by', type: 'varchar', length: 64, nullable: true })
  updatedBy!: string | null;
}
