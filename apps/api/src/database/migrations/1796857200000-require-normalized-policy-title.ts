import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 이관과 수집에서 채우는 원본 탐지 제목을 필수로 검사 */
export class RequireNormalizedPolicyTitle1796857200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    const options = runner.dataSource.options;
    const schema = runner.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');
    await runner.query(`ALTER TABLE ${schema}.source_policies ALTER COLUMN normalized_title SET NOT NULL`);
  }

  async down(runner: QueryRunner): Promise<void> {
    const options = runner.dataSource.options;
    const schema = runner.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');
    await runner.query(`ALTER TABLE ${schema}.source_policies ALTER COLUMN normalized_title DROP NOT NULL`);
  }
}
