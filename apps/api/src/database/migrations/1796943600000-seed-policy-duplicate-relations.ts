import type { MigrationInterface, QueryRunner } from 'typeorm';
import { refreshDuplicateRelationsV1 } from '../../modules/policies/repositories/duplicate-relations-v1.repository';

/** 기존 원본과 남아 있는 공개·대기 상태에서 최초 중복 쌍을 생성 */
export class SeedPolicyDuplicateRelations1796943600000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await refreshDuplicateRelationsV1(runner.manager);
  }

  async down(runner: QueryRunner): Promise<void> {
    const options = runner.dataSource.options;
    const schema = runner.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');
    const [row] = await runner.query(`SELECT EXISTS (SELECT 1 FROM ${schema}.policy_duplicate_relations) AS populated`);
    if (row.populated) throw new Error('중복 관계와 검수 이력은 이관 전 백업으로 복원하세요.');
  }
}
