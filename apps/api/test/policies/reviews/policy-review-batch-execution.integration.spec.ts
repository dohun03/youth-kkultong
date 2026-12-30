import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import { loadEnvironment } from '../../../src/common/environment';
import { createDataSource } from '../../../src/database/data-source';
import { Policy } from '../../../src/modules/policies/entities/policy.entity';
import { PolicyReview } from '../../../src/modules/policies/entities/policy-review.entity';
import { PolicyRepository } from '../../../src/modules/policies/repositories/policy.repository';
import { PolicyReviewRepository } from '../../../src/modules/policies/repositories/policy-review.repository';
import { PolicyReviewApprovalService } from '../../../src/modules/policies/services/reviews/policy-review-approval.service';
import { PolicyReviewRejectionService } from '../../../src/modules/policies/services/reviews/policy-review-rejection.service';
import { clearPolicyTables, createCollectionWriter, seedMigratedPolicies } from '../../helpers/policy-collection';
import { transformYouthCenterCollectionPolicy } from '../../../src/modules/ingestion/sources/youth-center/youth-center-policy.transform';

describe.each(['approve', 'reject'] as const)('일괄 호출용 %s 실행 경계', (action) => {
  const schema = `mvp3_step10_test_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource, connection: DataSource, reviews: PolicyReviewRepository;
  let approval: PolicyReviewApprovalService, rejection: PolicyReviewRejectionService;
  let created = false;
  beforeAll(async () => {
    admin = createDataSource(loadEnvironment()).setOptions({ entities: [], migrations: [] });
    await admin.initialize(); await admin.query(`CREATE SCHEMA "${schema}"`); created = true;
    connection = createDataSource(loadEnvironment()).setOptions({ schema, extra: { options: `-c search_path=${schema} -c timezone=Asia/Seoul` } });
    await connection.initialize(); await connection.runMigrations();
    reviews = new PolicyReviewRepository(loadEnvironment());
    approval = new PolicyReviewApprovalService(connection, reviews, new PolicyRepository());
    rejection = new PolicyReviewRejectionService(connection, reviews);
  });
  beforeEach(async () => { await clearPolicyTables(connection); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (connection?.isInitialized) await connection.destroy(); } finally {
      try { if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { if (admin?.isInitialized) await admin.destroy(); }
    }
  });

  /** 실제 수집 저장으로 공개 기준본과 변경 후보를 생성 */
  async function seed() {
    const base = { plcyNo: 'batch-execution', plcyNm: '기존 공개본', inqCnt: '10' };
    const target = { ...base, plcyNm: '검수 후보' };
    await seedMigratedPolicies(connection, [base]);
    const runner = connection.createQueryRunner();
    try { await createCollectionWriter(loadEnvironment()).runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: [transformYouthCenterCollectionPolicy(target, new Map())],
      collectedAt: new Date(),
    }); }
    finally { await runner.release(); }
    return connection.getRepository(PolicyReview).findOneByOrFail({ status: 'PENDING' });
  }
  /** 같은 공개 메서드의 마지막 옵션만 일괄 모드로 지정 */
  function processReview(review: PolicyReview) {
    const input = { contentHash: review.contentHash, baseContentHash: review.baseContentHash };
    return action === 'approve' ? approval.approve(review.id, { ...input, confirmYouthRelevance: true }, 'batch-reviewer', { batch: true })
      : rejection.reject(review.id, { ...input, reason: ' 공통 사유 ' }, 'batch-reviewer', { batch: true });
  }
  /** 저장 직후 실패를 주입해 앞선 공개 저장까지 롤백하는지 확인 */
  function afterWrite(work: (manager: EntityManager) => Promise<void>) {
    if (action === 'approve') {
      const original = reviews.approvePendingReview.bind(reviews);
      jest.spyOn(reviews, 'approvePendingReview').mockImplementation(async (...args) => { await original(...args); await work(args[0]); });
    } else {
      const original = reviews.rejectPendingReview.bind(reviews);
      jest.spyOn(reviews, 'rejectPendingReview').mockImplementation(async (...args) => { await original(...args); await work(args[0]); });
    }
  }

  it('트랜잭션 내부 SQL 제한을 적용하고 성공 후 연결의 기존 설정을 복원한다', async () => {
    const review = await seed();
    const runner = connection.createQueryRunner();
    await runner.connect();
    const before = await runner.query('SHOW statement_timeout');
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    afterWrite(async (manager) => {
      expect(await manager.query('SHOW lock_timeout')).toEqual([{ lock_timeout: '2s' }]);
      expect(await manager.query('SHOW statement_timeout')).toEqual([{ statement_timeout: '5s' }]);
    });
    const result = await processReview(review); create.mockRestore();
    expect(result.status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
    expect(runner.isReleased).toBe(true);
    expect(await connection.query('SHOW statement_timeout')).toEqual(before);
    const stored = await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id });
    if (action === 'reject') expect(stored.rejectionReason).toBe('공통 사유');
  });

  it.each(['40P01', '40001'])('%s는 롤백 후 새 트랜잭션에서 한 번만 재시도한다', async (code) => {
    const review = await seed(); let attempts = 0;
    const ids: string[] = [];
    afterWrite(async (manager) => {
      ids.push((await manager.query('SELECT txid_current()::text AS id'))[0].id);
      if (++attempts === 1) await manager.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='${code}'; END $$`);
    });
    await processReview(review);
    expect(attempts).toBe(2); expect(new Set(ids).size).toBe(2);
  });

  it.each(['55P03', '57014', '23514', '40P01', '40001'])('%s가 계속되면 미반영을 확인하고 재시도 횟수를 제한한다', async (code) => {
    const review = await seed(); let attempts = 0;
    const before = await connection.getRepository(Policy).find();
    afterWrite(async (manager) => { attempts++; await manager.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='${code}'; END $$`); });
    await expect(processReview(review)).rejects.toMatchObject({ stage: 'WRITE', commitOutcome: 'NOT_COMMITTED', rollbackConfirmed: true, cause: { driverError: { code } } });
    expect(attempts).toBe(['40P01', '40001'].includes(code) ? 2 : 1);
    expect(await connection.getRepository(Policy).find()).toEqual(before);
    expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id })).status).toBe('PENDING');
  });

  it('다른 연결의 원본 잠금은 실제 2초 SQL 제한으로 취소하고 미반영으로 끝낸다', async () => {
    const review = await seed(); const locker = connection.createQueryRunner();
    await locker.startTransaction();
    try {
      await locker.query(`SELECT id FROM "${schema}".source_policies WHERE id=$1 FOR UPDATE`, [review.sourcePolicyId]);
      await expect(processReview(review)).rejects.toMatchObject({ commitOutcome: 'NOT_COMMITTED', rollbackConfirmed: true, cause: { driverError: { code: '55P03' } } });
    } finally { await locker.rollbackTransaction(); await locker.release(); }
  });

  it('실제 긴 SQL은 5초에 취소하고 앞선 쓰기도 롤백한다', async () => {
    const review = await seed();
    afterWrite(async (manager) => { await manager.query('SELECT pg_sleep(10)'); });
    await expect(processReview(review)).rejects.toMatchObject({ stage: 'WRITE', commitOutcome: 'NOT_COMMITTED', rollbackConfirmed: true, cause: { driverError: { code: '57014' } } });
    expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id })).status).toBe('PENDING');
  });

  it('실제 COMMIT 뒤 응답 유실은 UNKNOWN이며 자동 재시도 없이 저장 상태를 유지한다', async () => {
    const review = await seed(); const runner = connection.createQueryRunner();
    const commit = runner.commitTransaction.bind(runner);
    jest.spyOn(runner, 'commitTransaction').mockImplementationOnce(async () => { await commit(); throw new Error('private COMMIT response'); });
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    await expect(processReview(review)).rejects.toMatchObject({ stage: 'COMMIT', commitOutcome: 'UNKNOWN' });
    expect(create).toHaveBeenCalledTimes(1); create.mockRestore();
    expect(runner.isReleased).toBe(true);
    expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id })).status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
  });

  it.each(['WRITE', 'COMMIT'])('%s 뒤 실제 응답을 지연하면 연결을 폐기하고 늦은 응답도 후속 처리를 막는다', async (stage) => {
    const review = await seed(); const runner = connection.createQueryRunner();
    const before = await connection.getRepository(Policy).find();
    const pid = (await runner.query('SELECT pg_backend_pid() AS pid'))[0].pid;
    let resume!: () => void;
    const lateResponse = new Promise<void>((resolve) => { resume = resolve; });
    const query = runner.query.bind(runner);
    const actualQuery = jest.spyOn(runner, 'query').mockImplementation(async (...args) => {
      // DB 실행은 끝내고 서비스로 전달하는 응답만 보류
      const value = await query(...args);
      if (args[0] === (stage === 'WRITE' ? 'SELECT 1 AS step10_late' : 'COMMIT')) await lateResponse;
      return value;
    });
    if (stage === 'WRITE') afterWrite(async (manager) => {
      await manager.query('SELECT 1 AS step10_late');
      await manager.query('SELECT 1 AS step10_following');
    });
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    try {
      await expect(processReview(review)).rejects.toMatchObject({ stage, commitOutcome: 'UNKNOWN', reason: 'OPERATION_TIMEOUT' });
      expect(create).toHaveBeenCalledTimes(1); create.mockRestore();
      expect(runner.isReleased).toBe(true);
      resume(); await new Promise<void>((resolve) => setImmediate(resolve));
      expect(actualQuery.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(stage === 'COMMIT' ? 1 : 0);
      expect(actualQuery.mock.calls.some(([sql]) => sql === 'SELECT 1 AS step10_following')).toBe(false);
      expect((await connection.query('SELECT pg_backend_pid() AS pid'))[0].pid).not.toBe(pid);
      const expected = stage === 'WRITE' ? 'PENDING' : action === 'approve' ? 'APPROVED' : 'REJECTED';
      expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id })).status).toBe(expected);
      if (stage === 'WRITE') expect(await connection.getRepository(Policy).find()).toEqual(before);
    } finally { resume(); create.mockRestore(); }
  });

  it('확정 뒤 반환 오류는 성공을 보존하고 폐기된 연결 대신 새 연결을 사용한다', async () => {
    const review = await seed(); const runner = connection.createQueryRunner();
    const pid = (await runner.query('SELECT pg_backend_pid() AS pid'))[0].pid;
    jest.spyOn(runner, 'release').mockRejectedValueOnce(new Error('private release'));
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    const result = await processReview(review); create.mockRestore();
    expect(result.status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
    expect((await connection.query('SELECT pg_backend_pid() AS pid'))[0].pid).not.toBe(pid);
    expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain('private');
  });

  it('DB 업무 충돌은 원래 409를 내부 원인으로 보존하고 쓰기를 시작하지 않는다', async () => {
    const review = await seed(); review.contentHash = '0'.repeat(64);
    await expect(processReview(review)).rejects.toMatchObject({ stage: 'READ', commitOutcome: 'NOT_COMMITTED', cause: { status: 409 } });
  });
});
