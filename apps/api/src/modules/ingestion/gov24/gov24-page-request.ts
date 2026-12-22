import { setTimeout as sleep } from 'node:timers/promises';
import type { Gov24Endpoint, SafeIngestionFailure } from '@youth-kkultong/shared';
import { recordPageAttempt } from '../services/page-attempt';
import type { PageAttemptObserver } from '../services/page-attempt';
import { GOV24_PAGE_SIZE, Gov24Error, validateGov24Page } from './gov24-page';

const BASE_URL = 'https://api.odcloud.kr/api/gov24/v3/';
// 요청 하나의 시간 제한과 전수 수집 한 번의 시간·횟수 한도를 구분
const REQUEST_TIMEOUT_MS = 30_000;
const MIN_INTERVAL_MS = 3_000;
const RUN_DURATION_MS = 15 * 60_000;
const MAX_CALLS = 60;
const MAX_PAGE_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 60_000;
const ERROR_FIELDS = ['code', 'errCd', 'resultCode', 'error'];
// 연결 초기화나 소켓 오류처럼 다시 시도해 회복될 수 있는 통신 오류 코드
const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'ENETUNREACH',
  'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** 검증을 통과한 페이지와 해당 페이지를 받기까지 보낸 요청 수 */
export interface Gov24PageResult {
  page: ReturnType<typeof validateGov24Page>;
  attempts: number;
}

/** 퍼센트 인코딩된 키는 한 번만 해제하고 헤더에 쓸 수 없는 키는 거부 */
function readKey(value: string | undefined): string {
  try {
    // 설정에서 양 끝 공백을 걷어내고 %로 이스케이프된 문자가 있으면 한 번만 복원
    const trimmed = value?.trim() ?? '';
    const decoded = trimmed.includes('%') ? decodeURIComponent(trimmed) : trimmed;
    // 원문 개행, 변환 후 빈 키, 공백이나 제어문자 등이 섞인 키는 헤더에 쓰기 전에 거부
    if (/[\r\n]/.test(value ?? '') || !decoded.trim() || !/^[!-~]+$/.test(decoded)) throw new Error();
    return decoded;
  } catch {
    // 환경변수 원문이나 디코딩 예외 대신 고정된 실패 코드만 상위로 전달
    throw new Gov24Error({ stage: 'API', reason: 'INVALID_API_KEY' });
  }
}

/** 서버가 Retry-After로 안내한 재요청 시각을 대기 밀리초로 환산 */
function parseRetryAfterMs(value: string | null): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // HTTP에서 허용하는 날짜 형식만 읽고, 해석할 수 없거나 이미 지난 날짜는 추가 대기 0으로 처리
  const isHttpDate = /^(?:[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/;
  const date = isHttpDate.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

/** 네트워크 오류에서 재시도할 수 있는 일시 코드만 확인 */
function isTemporaryNetworkError(error: unknown): boolean {
  // fetch는 하위 통신 오류를 TypeError의 cause(원인)에 담으므로 안쪽의 코드로 재시도 여부 판정
  if (!(error instanceof TypeError)) return false;
  const cause: unknown = error.cause;
  return typeof cause === 'object' && cause !== null && 'code' in cause
    && typeof cause.code === 'string' && TRANSIENT_NETWORK_CODES.has(cause.code);
}

/** 전수 수집 한 번의 HTTP 요청과 재시도를 맡고 세 엔드포인트에 같은 요청 한도를 적용 */
export class Gov24PageRequest {
  // 시스템 시각이 조정되어도 경과 시간이 튀지 않도록 실행 시간은 performance.now()로 계산
  private readonly deadline: number;
  // 성공·실패를 포함해 실제로 보낸 HTTP 요청 수
  private calls = 0;
  // 직전 시도의 응답 처리가 끝난 시각. 정상 응답 이후와 재시도 모두 이 시각부터 대기
  private lastRequestFinishedAt?: number;
  private readonly key: string;

  constructor(apiKey: string | undefined, private readonly onAttempt?: PageAttemptObserver) {
    this.key = readKey(apiKey);
    this.deadline = performance.now() + RUN_DURATION_MS;
  }

  /** 요청 횟수와 최소 간격을 고려해 마지막 요청이 수집 제한 시간 안에 시작 가능한지 확인 */
  checkRemainingRequests(
    requiredCalls: number,
    location: Partial<SafeIngestionFailure> = {},
    delayMs = MIN_INTERVAL_MS,
  ): void {
    if (this.calls + requiredCalls > MAX_CALLS) {
      throw new Gov24Error({ ...location, stage: 'API', reason: 'CALL_LIMIT' });
    }
    const now = performance.now();
    // 첫 요청은 바로 시작 가능. 이후에는 직전 요청이 끝난 시각에 대기 시간을 더해 시작 가능 시각 계산
    const nextStart = this.lastRequestFinishedAt === undefined ? now : Math.max(now, this.lastRequestFinishedAt + delayMs);
    // 앞으로의 응답 시간은 알 수 없으므로 최소 요청 간격만으로 마지막 요청의 가장 이른 시작 시각을 계산
    const earliestLastRequest = nextStart + (requiredCalls - 1) * MIN_INTERVAL_MS;
    this.checkDeadline(location, earliestLastRequest);
  }

  /** 현재 또는 예상 시각이 이번 수집의 15분 한도에 도달했는지 확인 */
  checkDeadline(location: Partial<SafeIngestionFailure> = {}, time = performance.now()): void {
    if (time >= this.deadline) throw new Gov24Error({ ...location, stage: 'API', reason: 'RUN_TIME_LIMIT' });
  }

  /** 요청 간격을 지켜 한 페이지를 수집. 일시 장애는 최초 요청 포함 최대 세 번 시도 */
  async fetchPageWithRetry(endpoint: Gov24Endpoint, pageNum: number, expectedTotal?: number): Promise<Gov24PageResult> {
    let delayMs = MIN_INTERVAL_MS;
    let previousFailure: SafeIngestionFailure | undefined;

    for (let attempts = 1; ; attempts++) {
      const location = { endpoint, pageNum, attempts };
      this.checkRemainingRequests(1, location, delayMs);
      // 타이머가 조금 일찍 끝날 수 있어 실제로 직전 시도 종료 후 필요한 시간이 지났는지 다시 확인
      while (this.lastRequestFinishedAt !== undefined && this.lastRequestFinishedAt + delayMs > performance.now()) {
        await sleep(Math.ceil(this.lastRequestFinishedAt + delayMs - performance.now()));
      }
      // 요청 직전 진행 상황을 기록. 기록을 기다리는 동안도 수집 시간은 흐르므로 요청 전 한도를 다시 확인
      await recordPageAttempt(this.onAttempt, { ...location, previousFailure });
      this.checkRemainingRequests(1, location, delayMs);

      const response = await this.requestPageOnce(endpoint, pageNum);
      this.lastRequestFinishedAt = performance.now();
      this.checkDeadline(location);

      // 요청 단계가 본문을 반환하면 응답 형식을 검사 후 반환
      if ('body' in response) {
        return {
          page: validateGov24Page(response.body, endpoint, pageNum, attempts, expectedTotal),
          attempts,
        };
      }

      const { reason, httpStatus, retryable, retryAfterMs } = response;
      previousFailure = { stage: 'API', reason, ...location, httpStatus };
      if (!retryable) throw new Gov24Error(previousFailure);
      if (retryAfterMs > MAX_RETRY_AFTER_MS) {
        throw new Gov24Error({ ...previousFailure, reason: 'RETRY_AFTER_LIMIT' });
      }
      if (attempts >= MAX_PAGE_ATTEMPTS) throw new Gov24Error(previousFailure);
      // 첫 실패 뒤 기본 3초, 두 번째 실패 뒤 기본 6초. 서버가 더 길게 요청했으면 그 간격 적용
      delayMs = Math.max(attempts * MIN_INTERVAL_MS, retryAfterMs);
    }
  }

  /** 고정 주소에만 인증 헤더를 보내고 응답 본문까지 제한 시간 안에 수신 */
  private async requestPageOnce(endpoint: Gov24Endpoint, pageNum: number): Promise<
    { body: unknown } | { reason: string; httpStatus?: number; retryable: boolean; retryAfterMs: number }
  > {
    const url = new URL(endpoint, BASE_URL);
    url.search = new URLSearchParams({ page: String(pageNum), perPage: String(GOV24_PAGE_SIZE), returnType: 'JSON' }).toString();

    // 요청 한 건은 최대 30초. 수집 전체에 남은 시간이 더 짧으면 그 시간에 맞춰 본문 수신까지 중단
    const signal = AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, Math.floor(this.deadline - performance.now()))));
    this.calls++;
    let status: number | undefined;
    let retryAfterMs = 0;

    try {
      // 리다이렉트는 직접 따라가지 않도록 설정해 인증 헤더를 정부24 주소에만 전송
      const response = await fetch(url, {
        headers: { Authorization: `Infuser ${this.key}`, Accept: 'application/json' }, signal, redirect: 'manual',
      });
      status = response.status;
      retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      // 401, 403, 429 등 즉시 중단할 HTTP 오류는 본문 스트림도 취소해 불필요한 다운로드 방지
      if (status !== 200 && (status < 500 || status > 599)) {
        void response.body?.cancel().catch(() => undefined);
        return { reason: 'HTTP_ERROR', httpStatus: status, retryable: false, retryAfterMs };
      }

      const raw = await response.text();
      let body: unknown;
      try { body = JSON.parse(raw); } catch { /* 5xx는 본문 형식과 별개로 재시도 가능 */ }

      // HTTP 200에도 정부24 자체 실패 코드가 들어올 수 있음. 코드 22·23은 5xx에서도 재시도 중단
      if (body && typeof body === 'object' && ERROR_FIELDS.some((field) => Object.hasOwn(body, field))) {
        const envelope = body as Record<string, unknown>;
        const quota = ERROR_FIELDS.some((field) => /^(?:0?22|0?23)$/.test(String(envelope[field])));
        if (quota || status === 200) {
          return { reason: quota ? 'QUOTA_OR_KEY_ERROR' : 'API_ERROR', httpStatus: status, retryable: false, retryAfterMs };
        }
      }
      if (status !== 200) return { reason: 'HTTP_ERROR', httpStatus: status, retryable: true, retryAfterMs };
      return { body };

    } catch (error) {
      // 오류 메시지 대신 고정 코드로 기록. 시간 초과·일시 통신 장애 또는 이미 확인한 5xx는 재시도 대상으로 유지
      const timedOut = signal.aborted;
      const networkFailure = !timedOut && isTemporaryNetworkError(error);
      return {
        reason: timedOut ? 'TIMEOUT' : networkFailure ? 'NETWORK' : 'REQUEST_ERROR',
        httpStatus: status, retryable: timedOut || networkFailure || (status !== undefined && status >= 500),
        retryAfterMs,
      };
    }
  }
}
