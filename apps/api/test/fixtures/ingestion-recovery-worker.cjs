// 격리 DB에서 실제 잠금, 접수와 반영 증거를 만든 뒤 강제 종료를 기다리는 독립 프로세스.
// Step 24에서 연결할 CLI 전체 수집과 구분하며 외부 API와 정책 자료는 사용하지 않음.
const { loadEnvironment } = require('../../dist/common/environment');
const { createDataSource } = require('../../dist/database/data-source');
const { IngestionRunRepository } = require('../../dist/modules/ingestion/repositories/ingestion-run.repository');
const { IngestionLockService } = require('../../dist/modules/ingestion/services/ingestion-lock.service');

/** 실제 소유 연결과 실행 증거를 유지해 부모가 종료 전후 상태를 확인할 수 있게 준비 */
async function main() {
  const environment = loadEnvironment();
  if (!/^\/mvp3_step23_[a-f0-9]{32}$/.test(new URL(environment.DATABASE_URL).pathname)) {
    throw new Error('복구 검증 전용 DB가 필요합니다.');
  }
  const db = createDataSource(environment);
  await db.initialize();
  const repository = new IngestionRunRepository();
  const lock = new IngestionLockService(db);
  await lock.runWithLock(async (runner) => {
    const owner = await lock.getOwner(runner);
    const run = await repository.createAccepted(runner.manager, { trigger: 'CLI', requestId: null, requestedBy: null, owner });
    const mode = process.argv[2];
    if (mode !== 'ACCEPTED') await repository.markRunning(runner.manager, run.id, owner);
    if (mode === 'BEFORE_COMMIT' || mode === 'AFTER_COMMIT') {
      await repository.markCommitUnknown(runner.manager, run.id, owner);
      await runner.startTransaction();
      const [{ now }] = await runner.query('SELECT clock_timestamp() AS now');
      await repository.saveCommittedResult(runner.manager, run.id, owner, {
        counts: { NEW: 2, CHANGED: 1, UNCHANGED: 3, MISSING: 4 },
        reviewCreatedCount: 3, reviewSupersededCount: 1, publicViewUpdatedCount: 2,
      }, now);
      if (mode === 'AFTER_COMMIT') await runner.commitTransaction();
    }
    process.send({ id: run.id, owner });
    await new Promise(() => {});
  });
}
main().catch(() => { process.stderr.write('독립 복구 검증 프로세스 실패\n'); process.exit(1); });
