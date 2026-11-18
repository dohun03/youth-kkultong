import type { EntityManager } from 'typeorm';

/** 일괄 호출에서만 SQL과 응답 대기 제한을 적용하는 내부 실행 옵션 */
export interface ReviewExecutionOptions { batch: true }

/** 같은 트랜잭션의 DB 작업과 쓰기 시작 표시를 업무 함수에 제공 */
export interface ReviewTransactionContext {
  manager: EntityManager;
  /** 첫 저장 직전에 호출해 쓰기 이후 실패를 구분 */
  markWriteStarted: () => void;
}

/** 실패 상황을 서비스에 전달 */
export class ReviewExecutionError extends Error {
  constructor(
    // 어디서 실패했는지
    readonly stage: 'VALIDATION' | 'CONNECT' | 'BEGIN' | 'CONFIGURE' | 'READ' | 'WRITE' | 'COMMIT',
    // 미반영 확정(NOT_COMMITTED)인지, 반영 여부 불명(UNKNOWN)인지
    readonly commitOutcome: 'NOT_COMMITTED' | 'UNKNOWN',
    // 시간초과 or 다른 오류인지
    readonly reason: 'OPERATION_TIMEOUT' | 'OPERATION_FAILED',
    // 롤백 성공 확인 여부
    readonly rollbackConfirmed: boolean,
    cause: unknown,
  ) {
    super(`검수 실행 실패: ${stage} / ${reason} / ${commitOutcome}`, { cause });
    this.name = 'ReviewExecutionError';
  }
}
