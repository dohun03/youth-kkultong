import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';
import type { JsonValue } from '@youth-kkultong/shared';

/** 서로 다른 두 원본의 중복 근거와 관리자 판단 이력을 보관 */
@Entity('policy_duplicate_relations')
@Unique('UQ_policy_duplicate_relations_pair', ['leftSourcePolicyId', 'rightSourcePolicyId'])
@Check('CHK_policy_duplicate_relations_order', 'left_source_policy_id < right_source_policy_id')
@Check('CHK_policy_duplicate_relations_decision', "decision IN ('UNDECIDED','SAME','DISTINCT','UNLINKED')")
@Check('CHK_policy_duplicate_relations_review', "decision <> 'UNDECIDED' OR needs_review = is_candidate")
@Check('CHK_policy_duplicate_relations_evidence', "jsonb_typeof(evidence) = 'object'")
@Check('CHK_policy_duplicate_relations_history', "jsonb_typeof(history) = 'array'")
@Check('CHK_policy_duplicate_relations_revision', 'revision > 0')
@Index('IDX_policy_duplicate_relations_left_decision', ['leftSourcePolicyId', 'decision'])
@Index('IDX_policy_duplicate_relations_right_decision', ['rightSourcePolicyId', 'decision'])
export class PolicyDuplicateRelation {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_policy_duplicate_relations' })
  id!: string;

  // 양끝 외래 키와 삭제 제한은 Migration에서 생성
  @Column({ name: 'left_source_policy_id', type: 'uuid' })
  leftSourcePolicyId!: string;

  @Column({ name: 'right_source_policy_id', type: 'uuid' })
  rightSourcePolicyId!: string;

  @Column({ type: 'varchar', length: 16 })
  decision!: 'UNDECIDED' | 'SAME' | 'DISTINCT' | 'UNLINKED';

  @Column({ name: 'is_candidate', type: 'boolean' })
  isCandidate!: boolean;

  @Column({ name: 'needs_review', type: 'boolean' })
  needsReview!: boolean;

  @Column({ type: 'jsonb' })
  evidence!: Record<string, JsonValue>;

  @Column({ type: 'integer', default: 1 })
  revision!: number;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  history!: JsonValue[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
