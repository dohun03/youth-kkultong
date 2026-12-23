import { QueryFailedError } from 'typeorm';
import type { EntityManager, QueryRunner } from 'typeorm';
import { PolicyReview } from '../entities/policy-review.entity';
import { Policy } from '../entities/policy.entity';

const POLICY_WRITE_LOCK_KEY = '202610180003';
export const COLLECTION_LOCK_TIMEOUT_SECONDS = 60;
const REVIEW_LOCK_TIMEOUT_SECONDS = 5;
export const POLICY_WRITE_LOCK_SQL = 'SELECT pg_advisory_xact_lock($1::bigint)';

/** 정책 쓰기 전역 잠금을 제한 시간 안에 얻지 못한 경우 */
export class PolicyWriteBusyError extends Error {}

/** 수집 저장과 검수가 같은 정책을 동시에 변경하지 않도록 트랜잭션 종료까지 잠금 */
export async function acquirePolicyWriteLock(runner: QueryRunner, operation: 'COLLECTION' | 'REVIEW'): Promise<void> {
  if (!runner.isTransactionActive) throw new Error('정책 쓰기 잠금에는 열린 트랜잭션이 필요합니다.');

  // 전역 잠금 대기만 별도로 제한하고 이후 행 잠금에는 원래 설정을 적용
  const [previous] = await runner.query('SHOW lock_timeout');
  const timeout = operation === 'COLLECTION' ? COLLECTION_LOCK_TIMEOUT_SECONDS : REVIEW_LOCK_TIMEOUT_SECONDS;
  await runner.query(`SET LOCAL lock_timeout = '${timeout}s'`);
  try {
    await runner.query(POLICY_WRITE_LOCK_SQL, [POLICY_WRITE_LOCK_KEY]);
  } catch (error) {
    // 같은 오류 코드가 후속 행 잠금에서 발생하면 전역 잠금 대기 초과와 구별
    if (error instanceof QueryFailedError && error.driverError.code === '55P03') {
      throw new PolicyWriteBusyError('정책 쓰기 잠금 대기 시간을 초과했습니다.');
    }
    throw error;
  }
  await runner.query("SELECT set_config('lock_timeout', $1, true)", [previous.lock_timeout]);
}

/** 수집 원본을 잠근 뒤 해당 원본의 대기 후보와 공개 기준본을 기본 키 순서로 잠금 */
export async function lockCollectionReviewRows(
  manager: EntityManager, source: string, originals: readonly { id: string; externalId: string }[],
): Promise<void> {
  if (!originals.length) return;

  // 원본을 묶음으로 나누면 뒤 묶음에 더 작은 후보 ID가 있을 수 있어 ID만 먼저 전체 순서대로 잠금
  await manager.getRepository(PolicyReview).createQueryBuilder('review')
    .select('review.id')
    .where('review.sourcePolicyId = ANY(:ids)', { ids: originals.map(({ id }) => id) })
    .andWhere('review.status = :pending', { pending: 'PENDING' })
    .orderBy('review.id', 'ASC').setLock('pessimistic_write').getRawMany();
  await manager.getRepository(Policy).createQueryBuilder('policy')
    .select('policy.id')
    .where('policy.source = :source', { source })
    .andWhere('policy.externalId = ANY(:externalIds)', { externalIds: originals.map(({ externalId }) => externalId) })
    .orderBy('policy.id', 'ASC').setLock('pessimistic_write').getRawMany();
}
