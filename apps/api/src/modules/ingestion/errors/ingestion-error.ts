const stageNames = {
  LOCK: '수집 잠금', LOCK_RELEASE: '연결 정리', DATABASE: '정책 저장', RUN_STATE: '실행 기록 처리',
  TRANSFORMATION: '정책 변환', HASH: '정책 해시 계산', LOG: '진단 기록',
} as const;

type FailureReason = 'CONNECT_FAILED' | 'ACQUIRE_FAILED' | 'UNLOCK_FAILED' | 'TRANSACTION_NOT_FINISHED'
  | 'ROLLBACK_FAILED' | 'CONNECTION_CLOSE_FAILED' | 'CONNECTION_RELEASE_FAILED' | 'OPERATION_TIMEOUT'
  | 'STATE_UNVERIFIED' | 'RECORD_WRITE_FAILED' | 'INVALID_TYPE' | 'REQUIRED' | 'TOO_LONG'
  | 'INVALID_TIMESTAMP' | 'INVALID_INTEGER' | 'INVALID_JSON_VALUE' | 'CYCLIC_REFERENCE' | 'HASH_FAILED';

/** 원문 대신 실행 단계와 고정 원인 코드로 전달하는 수집 오류 */
export class IngestionError extends Error {
  constructor(
    readonly stage: keyof typeof stageNames,
    readonly reason: FailureReason,
    readonly policyId?: string,
    readonly field?: string,
  ) {
    super(`온통청년 ${stageNames[stage]}에 실패했습니다 (${reason}).`);
    this.name = 'IngestionError';
  }
}
