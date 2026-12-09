import { Check, Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { JsonValue } from '@youth-kkultong/shared';

/** 확정한 중복 그룹의 대표 버전과 구성 변경 이력을 보관 */
@Entity('policy_duplicate_groups')
@Check('CHK_policy_duplicate_groups_status', `(status = 'ACTIVE' AND representative_source_policy_id IS NOT NULL)
  OR (status = 'CLOSED' AND representative_source_policy_id IS NULL AND pending_representative_content_hash IS NULL)`)
@Check('CHK_policy_duplicate_groups_hash', "pending_representative_content_hash IS NULL OR pending_representative_content_hash ~ '^[0-9a-f]{64}$'")
@Check('CHK_policy_duplicate_groups_revision', 'revision > 0')
@Check('CHK_policy_duplicate_groups_history', "jsonb_typeof(history) = 'array'")
export class PolicyDuplicateGroup {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_policy_duplicate_groups' })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: 'ACTIVE' | 'CLOSED';

  // 같은 그룹 소속을 확인하는 복합 지연 외래 키는 Migration에서 생성
  @Column({ name: 'representative_source_policy_id', type: 'uuid', nullable: true })
  representativeSourcePolicyId!: string | null;

  @Column({ name: 'pending_representative_content_hash', type: 'char', length: 64, nullable: true })
  pendingRepresentativeContentHash!: string | null;

  @Column({ type: 'integer', default: 1 })
  revision!: number;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  history!: JsonValue[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
