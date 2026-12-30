import { PolicyReviewsBatchService } from '../../../src/modules/policies/services/reviews/policy-reviews-batch.service';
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

describe.each(['approve', 'reject'] as const)('후보별 일괄 %s 실제 저장', (action) => {
  const schema = `mvp3_step11_test_${randomUUID().replaceAll('-', '')}`;
  let admin: DataSource, connection: DataSource, reviews: PolicyReviewRepository;
  let approval: PolicyReviewApprovalService, rejection: PolicyReviewRejectionService;
  let batch: PolicyReviewsBatchService;
  let created = false;
  beforeAll(async () => {
    admin = createDataSource(loadEnvironment()).setOptions({ entities: [], migrations: [] });
    await admin.initialize(); await admin.query(`CREATE SCHEMA "${schema}"`); created = true;
    connection = createDataSource(loadEnvironment()).setOptions({ schema, extra: { options: `-c search_path=${schema} -c timezone=Asia/Seoul` } });
    await connection.initialize(); await connection.runMigrations();
    reviews = new PolicyReviewRepository(loadEnvironment());
    approval = new PolicyReviewApprovalService(connection, reviews, new PolicyRepository());
    rejection = new PolicyReviewRejectionService(connection, reviews);
    batch = new PolicyReviewsBatchService(approval, rejection);
  });
  beforeEach(async () => { await clearPolicyTables(connection); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    try { if (connection?.isInitialized) await connection.destroy(); } finally {
      try { if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { if (admin?.isInitialized) await admin.destroy(); }
    }
  });

  /** 실제 수집 저장으로 서로 다른 원본의 변경 후보를 생성 */
  async function seed(count = 5) {
    const base = Array.from({ length: count }, (_, i) => ({ plcyNo: `batch-${i}`, plcyNm: '기존 공개본', inqCnt: '10' }));
    const target = base.map((item) => ({ ...item, plcyNm: `검수 후보 ${item.plcyNo}` }));
    await seedMigratedPolicies(connection, base);
    const runner = connection.createQueryRunner();
    try { await createCollectionWriter(loadEnvironment()).runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: target.map((item) => (transformYouthCenterCollectionPolicy(item, new Map()))),
      collectedAt: new Date(),
    }); }
    finally { await runner.release(); }
    const pending = await connection.getRepository(PolicyReview).find({ where: { status: 'PENDING' }, order: { id: 'ASC' } });
    return { pending, target };
  }
  /** 승인과 거절의 같은 입력 순서 및 인증 처리자로 일괄 실행 */
  function process(items: { id: string; contentHash: string; baseContentHash: string | null }[]) {
    return action === 'approve' ? batch.approve({ items, confirmYouthRelevance: true }, 'batch-reviewer')
      : batch.reject({ items, reason: ' 공통 거절 사유 ' }, 'batch-reviewer');
  }

  it('전체 성공 시 UUID와 처리자, 공통 사유 및 같은 해시 재수집 규칙을 유지한다', async () => {
    const { pending, target } = await seed();
    const result = await process(pending);
    expect(result.summary).toEqual({ total: 5, success: 5, conflict: 0, failed: 0, unknown: 0 });
    expect(result.items.map((item) => item.id)).toEqual(pending.map((item) => item.id));
    for (const review of pending) {
      const stored = await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id });
      expect(stored.status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
      expect(stored.reviewedBy).toBe('batch-reviewer');
      expect(stored.closedAt).not.toBeNull();
      if (action === 'reject') expect(stored.rejectionReason).toBe('공통 거절 사유');
      const published = await connection.getRepository(Policy).findOneByOrFail({ id: review.basePolicyId! });
      expect(published.contentHash).toBe(action === 'approve' ? review.contentHash : review.baseContentHash);
      expect(published.viewCount).toBe(10);
    }
    const runner = connection.createQueryRunner();
    try { await createCollectionWriter(loadEnvironment()).runCollectionTransaction(runner, {
      source: 'youthcenter',
      policies: target.map((item) => (transformYouthCenterCollectionPolicy(item, new Map()))),
      collectedAt: new Date(),
    }); }
    finally { await runner.release(); }
    expect(await connection.getRepository(PolicyReview).countBy({ status: 'PENDING' })).toBe(0);
    expect(await connection.getRepository(PolicyReview).count()).toBe(5);
  });

  it('정상, 종료, 오래된 해시, 없는 후보와 저장 실패가 섞여도 뒤 후보를 처리한다', async () => {
    const { pending } = await seed(6);
    await process([pending[1]]);
    /** 지정 후보의 저장 직후 DB 오류를 발생시켜 전체 롤백 확인 */
    const failAfterWrite = async (manager: EntityManager, id: string) => {
      if (id === pending[4].id) await manager.query("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514'; END $$");
    };
    if (action === 'approve') {
      const original = reviews.approvePendingReview.bind(reviews);
      jest.spyOn(reviews, 'approvePendingReview').mockImplementation(async (...args) => {
        await original(...args); await failAfterWrite(args[0], args[1]);
      });
    } else {
      const original = reviews.rejectPendingReview.bind(reviews);
      jest.spyOn(reviews, 'rejectPendingReview').mockImplementation(async (...args) => {
        await original(...args); await failAfterWrite(args[0], args[1]);
      });
    }
    const input = pending.map((item) => ({ id: item.id, contentHash: item.contentHash, baseContentHash: item.baseContentHash }));
    input[2].contentHash = '0'.repeat(64);
    input[3].id = randomUUID();
    const result = await process(input);
    expect(result.items.map((item) => item.outcome)).toEqual(['SUCCESS', 'CONFLICT', 'CONFLICT', 'FAILED', 'FAILED', 'SUCCESS']);
    expect(result.summary).toEqual({ total: 6, success: 2, conflict: 2, failed: 2, unknown: 0 });
    expect(result.items[1]).toMatchObject({ code: 'REVIEW_NOT_PENDING' });
    expect(result.items[2]).toMatchObject({ code: 'REVIEW_CONTENT_CONFLICT' });
    expect(result.items[3]).toMatchObject({ code: 'REVIEW_NOT_FOUND' });
    expect(result.items[4]).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    for (const i of [0, 5]) expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: pending[i].id })).status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
    expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: pending[4].id })).status).toBe('PENDING');
    expect((await connection.getRepository(Policy).findOneByOrFail({ id: pending[4].basePolicyId! })).contentHash).toBe(pending[4].baseContentHash);
  });

  it('실제 COMMIT 뒤 응답 유실은 UNKNOWN으로 남기고 새 연결로 다음 후보를 처리한다', async () => {
    const { pending } = await seed(2);
    const runner = connection.createQueryRunner();
    const commit = runner.commitTransaction.bind(runner);
    jest.spyOn(runner, 'commitTransaction').mockImplementationOnce(async () => { await commit(); throw new Error('private COMMIT response'); });
    const create = jest.spyOn(connection, 'createQueryRunner').mockReturnValueOnce(runner);
    const result = await process(pending); create.mockRestore();
    expect(result.summary).toEqual({ total: 2, success: 1, conflict: 0, failed: 0, unknown: 1 });
    expect(result.items[0]).toMatchObject({ outcome: 'UNKNOWN', code: 'REVIEW_OUTCOME_UNKNOWN' });
    expect(result.items[1].outcome).toBe('SUCCESS');
    expect(runner.isReleased).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private');
    for (const review of pending) expect((await connection.getRepository(PolicyReview).findOneByOrFail({ id: review.id })).status).toBe(action === 'approve' ? 'APPROVED' : 'REJECTED');
  });

  it('실제 원본 잠금 시간초과도 실패 항목에 담고 다음 후보는 성공한다', async () => {
    const { pending } = await seed(2); const locker = connection.createQueryRunner();
    await locker.startTransaction();
    try {
      await locker.query(`SELECT id FROM "${schema}".source_policies WHERE id=$1 FOR UPDATE`, [pending[0].sourcePolicyId]);
      const result = await process(pending);
      expect(result.summary).toEqual({ total: 2, success: 1, conflict: 0, failed: 1, unknown: 0 });
      expect(result.items[0]).toMatchObject({ outcome: 'FAILED', code: 'INTERNAL_SERVER_ERROR' });
      expect(result.items[1].outcome).toBe('SUCCESS');
    } finally { await locker.rollbackTransaction(); await locker.release(); }
  });
});
