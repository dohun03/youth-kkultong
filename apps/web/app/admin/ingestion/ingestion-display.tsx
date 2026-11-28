import type { IngestionCommitOutcome, IngestionRunStage, IngestionRunStatus, IngestionRunTrigger, SafeIngestionFailure } from '@youth-kkultong/shared';

export const triggerLabels: Record<IngestionRunTrigger, string> = { WEB: '웹 수동 수집', CLI: '명령행 수집', CRON: '자동 수집' };
export const statusLabels: Record<IngestionRunStatus, string> = {
  ACCEPTED: '접수 완료', RUNNING: '실행 중', SUCCESS: '정상 종료', FAILED: '실패', INTERRUPTED: '실행 종료 결과 확인 불가',
};
export const commitLabels: Record<IngestionCommitOutcome, string> = {
  COMMITTED: 'DB 반영 완료', NOT_COMMITTED: 'DB 미반영', UNKNOWN: 'DB 반영 여부 확인 불가',
};
export const stageLabels: Record<IngestionRunStage, string> = {
  LOCK: '수집 잠금 확보', API: '외부 API 조회', PAGE_VALIDATION: '페이지 검증', COLLECTION_VALIDATION: '전체 수집 검증',
  TRANSFORMATION: '정책 변환', HASH: '내용 해시 계산', DATABASE: 'DB 저장', LOCK_RELEASE: '잠금과 연결 정리',
  LOG: '로그 기록', COMPLETE: '완료', RUN_STATE: '실행 기록 처리',
};
const timeFormatter = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/** 상태와 주요 구역을 구분하는 장식용 선 아이콘 */
export function IngestionIcon({ name }: { name: 'activity' | 'detail' | 'success' | 'warning' | 'clock' }) {
  return <svg className="ingestion-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {name === 'activity' ? <path d="M3 12h4l3-8 4 16 3-8h4" /> : name === 'detail' ? <><path d="M6 3h9l3 3v15H6zM9 10h6M9 14h6M9 18h4" /></>
      : name === 'success' ? <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>
        : name === 'warning' ? <><path d="m12 3 10 18H2zM12 9v4M12 17h.01" /></>
          : <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
  </svg>;
}

/** 서버의 UTC 시각을 한국 시각으로 표시하고 NULL의 의미는 호출한 영역에서 지정 */
export function IngestionTime({ value, empty = '기록 없음' }: { value: string | null; empty?: string }) {
  return value === null ? <span className="ingestion-empty">{empty}</span>
    : <time dateTime={value}>{timeFormatter.format(new Date(value))} <span className="ingestion-timezone">(한국 시각)</span></time>;
}

const failureMessages: Record<string, string> = {
  CONNECT_FAILED: 'DB 연결을 확보하지 못했습니다.', ACQUIRE_FAILED: '수집 잠금을 확인하지 못했습니다.',
  UNLOCK_FAILED: '수집 잠금 해제에 실패했습니다.', TRANSACTION_NOT_FINISHED: '끝나지 않은 DB 작업이 발견되었습니다.',
  ROLLBACK_FAILED: 'DB 작업 취소를 확인하지 못했습니다.', CONNECTION_CLOSE_FAILED: 'DB 연결 종료에 실패했습니다.',
  CONNECTION_RELEASE_FAILED: 'DB 연결 반환에 실패했습니다.', OPERATION_TIMEOUT: '작업 응답 대기 시간이 초과되었습니다.',
  STATE_UNVERIFIED: '실행 상태를 확인하지 못했습니다.', RECORD_WRITE_FAILED: '실행 기록 저장에 실패했습니다.',
  PROCESS_INTERRUPTED: '실행이 중단되어 종료 결과를 확인할 수 없습니다.',
  INVALID_TYPE: '정책 필드의 자료형이 올바르지 않습니다.', REQUIRED: '필수 정책 정보가 없습니다.',
  TOO_LONG: '정책 정보의 길이가 허용 범위를 넘었습니다.', INVALID_TIMESTAMP: '정책 시각 형식이 올바르지 않습니다.',
  INVALID_INTEGER: '정책의 정수 값이 올바르지 않습니다.', INVALID_JSON_VALUE: '정책 자료 구조가 올바르지 않습니다.',
  CYCLIC_REFERENCE: '정책 자료에 순환 참조가 있습니다.', HASH_FAILED: '정책 내용 해시 계산에 실패했습니다.',
  COMMIT_OUTCOME_UNKNOWN: 'DB 저장 확정 응답을 확인하지 못했습니다.', QUERY_FAILED: 'DB 명령 실행에 실패했습니다.',
  NETWORK: '외부 API에 연결하지 못했습니다.', TIMEOUT: '외부 API 응답 대기 시간이 초과되었습니다.', REQUEST: '외부 API 요청에 실패했습니다.',
  INVALID_RESPONSE: '외부 API 응답 형식이 올바르지 않습니다.', PAGE_NUMBER_MISMATCH: '응답 페이지 번호가 요청과 다릅니다.',
  PAGE_SIZE_MISMATCH: '응답 페이지 크기가 요청과 다릅니다.', PAGE_SIZE_EXCEEDED: '응답 건수가 페이지 크기를 넘었습니다.',
  PAGE_COUNT_MISMATCH: '페이지의 정책 건수가 맞지 않습니다.', TOTAL_COUNT_CHANGED: '수집 중 전체 정책 건수가 변경되었습니다.',
  TOTAL_COUNT_MISMATCH: '수집 건수가 전체 정책 건수와 다릅니다.', PAGE_MISSING: '수집된 페이지가 누락되었습니다.',
  DUPLICATE_POLICY_ID: '중복된 정책 식별자가 발견되었습니다.', UNEXPECTED_ERROR: '처리 중 오류가 발생했습니다.',
};
const requestFailures: Record<string, string> = {
  NETWORK: '외부 API 연결 실패', TIMEOUT: '외부 API 응답 시간 초과', REQUEST: '외부 API 요청 실패',
  HTTP: '외부 API HTTP 오류', API: '외부 API 처리 오류', E003: '외부 API 접근 거부',
};

/** 허용된 원인 코드를 한국어 고정 문구로 변환하고 알 수 없는 코드는 안전한 안내로 표시 */
export function failureMessage(failure: SafeIngestionFailure): string {
  if (Object.hasOwn(failureMessages, failure.reason)) return failureMessages[failure.reason];
  for (const prefix of ['RETRY_EXHAUSTED_', 'NON_RETRYABLE_']) {
    if (!failure.reason.startsWith(prefix)) continue;
    const kind = failure.reason.slice(prefix.length);
    if (Object.hasOwn(requestFailures, kind)) {
      return `${requestFailures[kind]}${prefix === 'RETRY_EXHAUSTED_' ? '로 재시도 횟수를 모두 사용했습니다.' : '로 수집을 중단했습니다.'}`;
    }
  }
  return '상세 원인을 표시할 수 없는 오류가 발생했습니다.';
}
