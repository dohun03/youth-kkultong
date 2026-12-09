import { Inject, Injectable } from '@nestjs/common';
import { ENVIRONMENT } from '../../../common/environment';
import type { Environment } from '../../../common/environment';
import { parseYouthCenterPageResponse } from './youth-center-response.schema';
import type { YouthCenterListResponse, YouthCenterRawPolicy } from './youth-center-response.schema';
import { validateYouthCenterCollection, validateYouthCenterPage, YouthCenterCollectionValidationError } from './youth-center-page.validation';

/** HTTP 상태와 온통청년의 성공 여부를 분리한 단일 페이지 응답 */
export interface YouthCenterPageResponse {
  httpStatus: number;
  httpOk: boolean;
  apiSuccess: boolean;
  body: unknown;
  retryAfter: string | null;
}

/** 응답 구조, 페이지 번호, 정책 ID 중복 검증을 통과한 데이터와 실제 요청 횟수 */
export interface YouthCenterValidatedPageResponse extends YouthCenterPageResponse {
  body: YouthCenterListResponse;
  attempts: number;
}

/** API 통신 실패를 페이지 번호와 NETWORK, TIMEOUT, REQUEST 종류로 구분해 전달하는 오류 */
export class YouthCenterRequestError extends Error {
  constructor(
    readonly pageNum: number,
    readonly kind: 'NETWORK' | 'TIMEOUT' | 'REQUEST',
  ) {
    super(`온통청년 ${pageNum}페이지 ${kind === 'TIMEOUT' ? '요청 시간이 초과되었습니다.' : '통신에 실패했습니다.'}`);
    this.name = 'YouthCenterRequestError';
  }
}

/** 페이지 수집을 중단한 원인과 시도 횟수, HTTP 상태를 상위 수집 처리에 전달하는 오류 */
export class YouthCenterPageError extends Error {
  constructor(
    readonly pageNum: number,
    readonly attempts: number,
    readonly reason: 'RETRY_EXHAUSTED' | 'NON_RETRYABLE',
    readonly failure: 'NETWORK' | 'TIMEOUT' | 'REQUEST' | 'HTTP' | 'API' | 'E003',
    readonly httpStatus?: number,
  ) {
    super(`온통청년 ${pageNum}페이지 ${attempts}회 시도 후 실패했습니다 (${reason}, ${failure}).`);
    this.name = 'YouthCenterPageError';
  }
}

/** 페이지 요청 직전 시도 횟수와 이전 실패 원인을 기록할 함수 */
export type YouthCenterAttemptObserver = (
  pageNum: number, attempts: number, previousFailure?: Pick<YouthCenterPageError, 'failure' | 'httpStatus'>,
) => Promise<void>;

/** 온통청년 정책 목록을 페이지별로 요청하고, 요청 간격 조절과 재시도, 응답 검증 수행 */
@Injectable()
export class YouthCenterClient {
  // 다음 페이지 요청까지 설정된 간격을 확보하기 위해 직전 페이지 처리 종료 시각 보관
  private lastPageFinishedAt?: number;

  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** 첫 응답의 전체 건수에 맞춰 목록을 순차 수집하고 최종 완전성을 검사 */
  async collectPolicies(recordAttempt?: YouthCenterAttemptObserver): Promise<YouthCenterRawPolicy[]> {
    // 전체 수집 과정 동안 중복 정책 ID를 걸러내기 위한 집합
    const seenIds = new Set<string>();
    // 1페이지를 먼저 호출해 실제 전체 건수(totCount)와 페이지 크기(pageSize)를 확보
    const firstPage = await this.fetchPageWithRetry(1, seenIds, recordAttempt);
    const { totCount, pageSize } = firstPage.body.result.pagging;
    // 데이터가 0건이어도 이미 1페이지는 조회했으므로 최소 1페이지까지는 확인 대상으로 잡음
    const totalPages = Math.max(1, Math.ceil(totCount / pageSize));
    // 실제로 응답을 받은 페이지 번호를 기록해 누락 페이지가 없는지 나중에 검증
    const receivedPages = new Set([firstPage.body.result.pagging.pageNum]);
    const policies = [...firstPage.body.result.youthPolicyList];

    // 2페이지부터 마지막 페이지까지 순서대로 가져오며 전체 건수 변동 여부를 감시
    for (let pageNum = 2; pageNum <= totalPages; pageNum += 1) {
      const page = await this.fetchPageWithRetry(pageNum, seenIds, recordAttempt);
      const { pagging, youthPolicyList } = page.body.result;
      // 수집 도중 전체 건수가 바뀌면 페이지 경계가 어긋날 수 있으므로 즉시 검증 오류 발생
      if (pagging.totCount !== totCount) {
        throw new YouthCenterCollectionValidationError('TOTAL_COUNT_CHANGED', {
          expected: totCount, actual: pagging.totCount,
        }, pageNum, page.attempts);
      }
      receivedPages.add(pagging.pageNum);
      for (const policy of youthPolicyList) policies.push(policy);
    }

    // 전체 건수, 예상 페이지 수, 수신 페이지 집합이 모두 맞는지 최종 검증
    validateYouthCenterCollection(policies, totCount, totalPages, receivedPages);
    return policies;
  }

  /** 지정한 페이지를 요청하고 일시 오류만 재시도한 뒤, 응답 구조와 전체 수집 내 정책 ID 중복 검증 */
  async fetchPageWithRetry(
    pageNum: number, seenIds = new Set<string>(), onAttempt?: YouthCenterAttemptObserver,
  ): Promise<YouthCenterValidatedPageResponse> {
    // 이전 페이지 종료 후 요청 간격 유지
    if (this.lastPageFinishedAt !== undefined) {
      const elapsed = performance.now() - this.lastPageFinishedAt;
      await this.wait(this.environment.YOUTH_CENTER_REQUEST_DELAY_MS - elapsed);
    }

    try {
      let previousFailure: Pick<YouthCenterPageError, 'failure' | 'httpStatus'> | undefined;
      for (let attempt = 1; ; attempt += 1) {
        // 재시도를 포함해 실제 요청 직전에 페이지와 시도 횟수 기록
        try { await onAttempt?.(pageNum, attempt, previousFailure); }
        catch {
          try { process.stderr.write('수집 진단 경고 PAGE_ATTEMPT_LOG_FAILED\n'); } catch { /* 출력 수단 소진 */ }
        }
        // 현재 시도의 HTTP 응답 또는 통신 오류 보관
        let response: YouthCenterPageResponse | undefined;
        let requestError: YouthCenterRequestError | undefined;
        try {
          response = await this.fetchPage(pageNum);
        } catch (error) {
          // 일시 오류가 아니면 반복하지 않는다.
          if (!(error instanceof YouthCenterRequestError)) throw error;
          requestError = error;
        }

        const body = response?.body;

        // 응답의 errorCode 또는 resultCode에서 재시도 없이 중단할 e003 오류 코드 확인
        const isE003 = typeof body === 'object' && body !== null
          && (('errorCode' in body && body.errorCode === 'e003')
            || ('resultCode' in body && body.resultCode === 'e003'));

        if (response?.httpOk && response.apiSuccess && !isE003) {
          // 성공 응답의 구조 검증. 실패하면 재시도 없이 호출자에게 전달한다.
          const validatedBody = parseYouthCenterPageResponse(response.body, pageNum, attempt);
          // 요청·응답 일치 여부와 수집한 정책 ID 중복 검증
          validateYouthCenterPage(validatedBody, pageNum, this.environment.YOUTH_CENTER_PAGE_SIZE, seenIds, attempt);
          return { ...response, body: validatedBody, attempts: attempt };
        }

        // 통신 장애, 시간 초과, HTTP 429와 5xx만 재시도 대상으로 분류하고 실패 원인 결정
        const status = response?.httpStatus;
        const retryable = !isE003 && (requestError
          ? requestError.kind !== 'REQUEST'
          : status === 429 || (status !== undefined && status >= 500 && status <= 599));
        const failure = isE003 ? 'E003'
          : requestError ? requestError.kind : response?.httpOk ? 'API' : 'HTTP';
        if (!retryable || attempt >= this.environment.YOUTH_CENTER_MAX_ATTEMPTS) {
          throw new YouthCenterPageError(
            pageNum, attempt, retryable ? 'RETRY_EXHAUSTED' : 'NON_RETRYABLE', failure, status,
          );
        }
        // 재시도 전 대기 후 다음 시도로 진행
        previousFailure = { failure, httpStatus: status };
        await this.wait(this.retryDelay(response?.retryAfter ?? null, attempt));
      }
    } finally {
      // 성공·실패와 관계없이 페이지 종료 시각 갱신
      this.lastPageFinishedAt = performance.now();
    }
  }

  /** GET 요청으로 정책 한 페이지를 가져와 HTTP 상태와 본문을 반환하고, 통신 실패는 안전한 오류로 변환 */
  async fetchPage(pageNum: number): Promise<YouthCenterPageResponse> {
    if (!Number.isSafeInteger(pageNum) || pageNum < 1) {
      throw new RangeError('온통청년 요청 페이지는 1 이상의 안전한 정수여야 합니다.');
    }

    const apiKey = this.environment.YOUTH_CENTER_API_KEY;
    if (!apiKey) {
      throw new Error('온통청년 호출에 필요한 YOUTH_CENTER_API_KEY가 설정되지 않았습니다.');
    }

    const url = new URL('https://www.youthcenter.go.kr/go/ythip/getPlcy');
    url.search = new URLSearchParams({
      apiKeyNm: apiKey,
      pageType: '1',
      rtnType: 'json',
      pageNum: String(pageNum),
      pageSize: String(this.environment.YOUTH_CENTER_PAGE_SIZE),
    }).toString();

    // 응답 본문 읽기까지 30초로 제한하고, 인증키가 있는 URL의 리다이렉트는 따르지 않는다.
    const signal = AbortSignal.timeout(30_000);
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      text = await response.text();
    } catch (error) {
      // 원본 오류에는 URL이 섞일 수 있어 확인된 일시 연결 오류의 종류만 전달한다.
      const cause = typeof error === 'object' && error !== null && 'cause' in error ? error.cause : error;
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
      const timedOut = signal.aborted
        || (typeof error === 'object' && error !== null && 'name' in error && error.name === 'TimeoutError')
        || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(String(code));
      const networkFailure = [
        'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN',
        'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET',
      ].includes(String(code));
      throw new YouthCenterRequestError(pageNum, timedOut ? 'TIMEOUT' : networkFailure ? 'NETWORK' : 'REQUEST');
    }

    // HTML·빈 본문·깨진 JSON도 정상 JSON으로 바꾸지 않고 원문으로 반환한다.
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }

    return {
      httpStatus: response.status,
      httpOk: response.ok,
      apiSuccess: typeof body === 'object' && body !== null && 'resultCode' in body && body.resultCode === 200,
      body,
      retryAfter: response.headers.get('retry-after'),
    };
  }

  /** 서버가 Retry-After 헤더로 지정한 대기 시간을 계산하고, 유효한 값이 없으면 시도 횟수당 1초 적용 */
  private retryDelay(retryAfter: string | null, attempt: number): number {
    const value = retryAfter?.trim() ?? '';
    if (/^\d+$/.test(value)) {
      const milliseconds = Number(value) * 1000;
      if (Number.isSafeInteger(milliseconds)) return milliseconds;
    } else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(value)) {
      // 시간대 표기가 없는 구형 HTTP 날짜(asctime)도 GMT로 해석한다.
      const date = Date.parse(value.endsWith('GMT') ? value : `${value} GMT`);
      if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }
    return attempt * 1000;
  }

  /** 지정된 시간만큼 다음 요청을 미루고, 타이머 최대 시간을 넘는 대기는 여러 번으로 나눠 처리 */
  private async wait(milliseconds: number): Promise<void> {
    let remaining = Math.ceil(milliseconds);
    while (remaining > 0) {
      const delay = Math.min(remaining, 2_147_483_647);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      remaining -= delay;
    }
  }
}
