import type { Gov24Endpoint, SafeIngestionFailure } from '@youth-kkultong/shared';

/** 요청 직전의 페이지와 시도 번호. 재시도라면 앞선 요청의 실패 정보를 함께 전달 */
export interface PageAttempt {
  endpoint?: Gov24Endpoint;
  pageNum: number;
  attempts: number;
  previousFailure?: SafeIngestionFailure;
}

/** 출처별 요청을 공통 수집 로그에 전달하는 함수 */
export type PageAttemptObserver = (attempt: PageAttempt) => Promise<void>;

/** 진단 기록이 실패해도 실제 요청과 재시도는 계속 진행 */
export async function recordPageAttempt(observer: PageAttemptObserver | undefined, attempt: PageAttempt): Promise<void> {
  try {
    await observer?.(attempt);
  } catch {
    try { process.stderr.write('수집 진단 경고 PAGE_ATTEMPT_LOG_FAILED\n'); }
    catch { /* 표준 오류 출력도 사용할 수 없는 경우 */ }
  }
}
