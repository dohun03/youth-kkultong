import { Inject, Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { ENVIRONMENT } from '../../../common/environment';
import type { Environment } from '../../../common/environment';
import { serializePolicyContent } from '../normalization/policy-content-hash';
import { GOV24_PAGE_SIZE, Gov24Error, gov24Endpoints, validateGov24Page } from './gov24-page';
import type { Gov24Endpoint, SafeIngestionFailure } from '@youth-kkultong/shared';
import type { Gov24RawPolicy, Gov24Row } from './gov24-page';

const BASE_URL = 'https://api.odcloud.kr/api/gov24/v3/';
// 요청 하나의 시간 제한과 전수 수집 한 번의 시간·횟수 한도를 구분
const REQUEST_TIMEOUT = 30_000;
const MIN_INTERVAL = 3_000;
const RUN_DURATION = 15 * 60_000;
const MAX_CALLS = 60;
const ERROR_FIELDS = ['code', 'errCd', 'resultCode', 'error'];
// 연결 초기화나 소켓 오류처럼 다시 시도해 회복될 수 있는 통신 오류 코드
const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETDOWN', 'ENETUNREACH',
  'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** 각 HTTP 요청 직전에 호출해 엔드포인트 이름, 페이지, 이번 시도 번호와 직전 실패를 기록하는 함수 */
export type Gov24AttemptObserver = (
  endpoint: Gov24Endpoint,
  pageNum: number,
  attempts: number,
  previous?: SafeIngestionFailure,
) => Promise<void>;

/** 검증을 통과한 페이지와 해당 페이지를 받기까지 보낸 요청 수 */
interface Gov24PageResult {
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
function retryAfterMs(value: string | null): number {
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

/** 페이지 재조회에서 목록의 조회수만 제외한 전체 응답을 비교 */
function pageFingerprint(endpoint: Gov24Endpoint, page: ReturnType<typeof validateGov24Page>): string {
  const data = endpoint === 'serviceList' ? page.data.map(({ 조회수: _views, ...row }) => row) : page.data;
  // 객체의 키 순서만 정렬하고 행 배열의 순서는 유지해 첫 페이지의 순서 변경도 감지
  return serializePolicyContent({ ...page, data }, 'FIRST_PAGE');
}

/** 정부24 API 엔드포인트(요청 경로)별로 페이지를 검증하고 서비스 ID로 같은 정책의 원본 세 행을 결합 */
@Injectable()
export class Gov24Client {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** 목록·상세·지원조건의 첫 페이지로 호출량을 확인한 뒤 전수 수집과 ID 결합 */
  async collectPolicies(onAttempt?: Gov24AttemptObserver): Promise<Gov24RawPolicy[]> {
    // 수집마다 요청 관리 객체를 새로 만들고, 세 엔드포인트의 호출 횟수와 경과 시간을 한곳에서 계산
    const run = new Gov24RequestRun(readKey(this.environment.GOV24_API_KEY), onAttempt);

    // 1단계. 목록·상세·지원조건 API의 첫 페이지를 실제로 각각 받아 전체 건수를 비교하고 남은 요청 수를 계산
    const firstPages = {
      serviceList: await run.page('serviceList', 1),
      serviceDetail: await run.page('serviceDetail', 1),
      supportConditions: await run.page('supportConditions', 1),
    };
    // 빈 응답을 저장하면 기존 정책이 모두 누락 처리될 수 있어 전체 건수가 0이면 수집 중단
    const total = firstPages.serviceList.page.totalCount;
    if (total === 0) throw new Gov24Error({ stage: 'COLLECTION_VALIDATION', reason: 'EMPTY_COLLECTION' });
    for (const endpoint of gov24Endpoints) {
      if (firstPages[endpoint].page.totalCount !== total) {
        throw new Gov24Error({ stage: 'COLLECTION_VALIDATION', reason: 'ENDPOINT_COUNT_MISMATCH', endpoint, pageNum: 1 });
      }
    }
    // 1,000건으로 나눈 뒤 올림하여 마지막 페이지에 남은 일부까지 포함
    const pageCount = Math.ceil(total / GOV24_PAGE_SIZE);
    // 엔드포인트마다 남은 페이지(pageCount - 1)와 (빈 페이지 확인/첫 페이지 재조회) 2회를 합산
    // 즉, 3 * (pageCount + 1)
    run.checkRemainingRequests(gov24Endpoints.length * (pageCount + 1));

    // 2단계. 각 엔드포인트를 순서대로 끝까지 수집. 각 Map에서는 서비스 ID로 원본 행을 조회
    const list = await this.collectEndpointRows(run, 'serviceList', firstPages.serviceList, pageCount);
    const detail = await this.collectEndpointRows(run, 'serviceDetail', firstPages.serviceDetail, pageCount);
    const conditions = await this.collectEndpointRows(run, 'supportConditions', firstPages.supportConditions, pageCount);

    // 3단계. 목록을 기준으로 순회하면서 상세·지원조건 Map의 ID를 확인 후 저장
    const policies: Gov24RawPolicy[] = [];

    for (const [id, serviceList] of list) {
      const serviceDetail = detail.get(id);
      const supportConditions = conditions.get(id);
      if (!serviceDetail || !supportConditions) throw new Gov24Error({
        stage: 'COLLECTION_VALIDATION', reason: 'SERVICE_ID_SET_MISMATCH',
        endpoint: serviceDetail ? 'supportConditions' : 'serviceDetail',
      });
      // 하나의 정책으로 묶어서 저장
      policies.push({ serviceList, serviceDetail, supportConditions });
    }

    // 추가 요청 없이 결합을 마친 시점에도 수집 시간 한도를 확인한 뒤 저장 경로에 전달
    run.checkDeadline();

    return policies;
  }

  /** 엔드포인트 하나의 전체 페이지를 검증하고, <서비스 ID, 원본> 형태의 Map을 반환 */
  private async collectEndpointRows(
    run: Gov24RequestRun,
    endpoint: Gov24Endpoint,
    first: Gov24PageResult,
    pageCount: number,
  ) {
    const total = first.page.totalCount;
    const rowsByServiceId = new Map<string, Gov24Row>();

    /** 각 데이터를 순회하면서 <서비스 ID, 원본> Map을 저장하는 함수 */
    const addRows = ({ page, attempts }: Gov24PageResult) => {
      for (const row of page.data) {
        const id = row['서비스ID'] as string;
        // 같은 엔드포인트에서 ID가 중복되면 발생 페이지를 기록하고 중단
        if (rowsByServiceId.has(id)) throw new Gov24Error({
          stage: 'COLLECTION_VALIDATION', reason: 'DUPLICATE_SERVICE_ID', endpoint, pageNum: page.page, attempts,
        });

        rowsByServiceId.set(id, row);
      }
    };
    // 첫번째 수집된 데이터로 수행
    addRows(first);
    // 두번째 부터 끝까지 실제 수집을 진행하며 수행
    for (let pageNum = 2; pageNum <= pageCount; pageNum++) {
      addRows(await run.page(endpoint, pageNum, total));
    }

    // 마지막 페이지 바로 뒤가 비었는지 검증해 서버가 알린 전체 건수가 실제 응답과 맞는지 확인
    await run.page(endpoint, pageCount + 1, total);
    // 수집 도중 데이터가 바뀌면 페이지 경계가 밀릴 수 있어 처음 받았던 페이지를 한 번 더 대조
    const recheck = await run.page(endpoint, 1, total);
    if (pageFingerprint(endpoint, recheck.page) !== pageFingerprint(endpoint, first.page)) {
      throw new Gov24Error({
        stage: 'COLLECTION_VALIDATION', reason: 'FIRST_PAGE_CHANGED', endpoint, pageNum: 1, attempts: recheck.attempts,
      });
    }

    return rowsByServiceId;
  }
}

/** 전수 수집 한 번의 HTTP 요청과 재시도를 맡고 세 엔드포인트에 같은 요청 한도를 적용 */
class Gov24RequestRun {
  // 시스템 시각이 조정되어도 경과 시간이 튀지 않도록 실행 시간은 performance.now()로 계산
  private readonly deadline = performance.now() + RUN_DURATION;
  // 성공·실패를 포함해 실제로 보낸 HTTP 요청 수
  private calls = 0;
  // 직전 시도의 응답 처리가 끝난 시각. 정상 응답 이후와 재시도 모두 이 시각부터 대기
  private finishedAt?: number;

  constructor(private readonly key: string, private readonly onAttempt?: Gov24AttemptObserver) {}

  /** 앞으로 보낼 요청이 (전체 최대 60회 + 최소 대기 간격 + 15분 안에) 시작할 수 있는지 확인 */
  checkRemainingRequests(
    requiredCalls: number,
    location: Partial<SafeIngestionFailure> = {},
    delay = MIN_INTERVAL,
  ): void {
    if (this.calls + requiredCalls > MAX_CALLS) {
      throw new Gov24Error({ ...location, stage: 'API', reason: 'CALL_LIMIT' });
    }
    const now = performance.now();
    // 첫 요청은 바로 시작 가능. 이후에는 직전 요청이 끝난 시각에 대기 시간을 더해 시작 가능 시각 계산
    const nextStart = this.finishedAt === undefined ? now : Math.max(now, this.finishedAt + delay);
    // 앞으로의 응답 시간은 알 수 없으므로 최소 요청 간격만으로 마지막 요청의 가장 이른 시작 시각을 계산
    const earliestLastRequest = nextStart + (requiredCalls - 1) * MIN_INTERVAL;
    this.checkDeadline(location, earliestLastRequest);
  }

  /** 현재 또는 예상 시각이 이번 수집의 15분 한도에 도달했는지 확인 */
  checkDeadline(location: Partial<SafeIngestionFailure> = {}, time = performance.now()): void {
    if (time >= this.deadline) throw new Gov24Error({ ...location, stage: 'API', reason: 'RUN_TIME_LIMIT' });
  }

  /** 요청 간격을 지켜 한 페이지를 수집. 일시 장애는 최초 요청 포함 최대 세 번 시도 */
  async page(endpoint: Gov24Endpoint, pageNum: number, expectedTotal?: number): Promise<Gov24PageResult> {
    let delay = MIN_INTERVAL;
    let previous: SafeIngestionFailure | undefined;

    for (let attempts = 1; ; attempts++) {
      const location = { endpoint, pageNum, attempts };
      this.checkRemainingRequests(1, location, delay);
      // 타이머가 조금 일찍 끝날 수 있어 실제로 직전 시도 종료 후 필요한 시간이 지났는지 다시 확인
      while (this.finishedAt !== undefined && this.finishedAt + delay > performance.now()) {
        await sleep(Math.ceil(this.finishedAt + delay - performance.now()));
      }
      // 요청 직전 진행 상황을 기록. 기록을 기다리는 동안도 수집 시간은 흐르므로 요청 전 한도를 다시 확인
      try { await this.onAttempt?.(endpoint, pageNum, attempts, previous); }
      catch { process.stderr.write('수집 진단 경고 PAGE_ATTEMPT_LOG_FAILED\n'); }
      this.checkRemainingRequests(1, location, delay);

      // 실제 수집 진행
      const response = await this.request(endpoint, pageNum);
      this.finishedAt = performance.now();
      this.checkDeadline(location);

      // 요청 단계가 본문을 반환하면 응답 형식을 검사 후 반환
      if ('body' in response) {
        return {
          page: validateGov24Page(response.body, endpoint, pageNum, attempts, expectedTotal),
          attempts,
        };
      }

      // 위에서 실패한 경우
      const { reason, httpStatus, retryable, retryAfter } = response;
      previous = { stage: 'API', reason, ...location, httpStatus };
      // 재시도할 수 없는 오류, 세 번의 시도 소진, 서버가 60초를 넘게 기다리라고 한 경우 종료
      if (!retryable || attempts === 3 || retryAfter > 60_000) {
        throw new Gov24Error({ ...previous, reason: retryAfter > 60_000 && retryable ? 'RETRY_AFTER_LIMIT' : reason });
      }
      // 첫 실패 뒤 기본 3초, 두 번째 실패 뒤 기본 6초. 서버가 더 길게 요청했으면 그 간격 적용
      delay = Math.max(attempts * MIN_INTERVAL, retryAfter);
    }
  }

  /** 실제 API 수집: 고정 주소에만 인증 헤더를 보내고 본문을 받을 때까지 요청 시간을 제한 */
  private async request(endpoint: Gov24Endpoint, pageNum: number): Promise<
    { body: unknown } | { reason: string; httpStatus?: number; retryable: boolean; retryAfter: number }
  > {
    const url = new URL(endpoint, BASE_URL);
    url.search = new URLSearchParams({ page: String(pageNum), perPage: String(GOV24_PAGE_SIZE), returnType: 'JSON' }).toString();

    // 요청 한 건은 최대 30초. 수집 전체에 남은 시간이 더 짧으면 그 시간에 맞춰 본문 수신까지 중단
    const signal = AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT, Math.floor(this.deadline - performance.now()))));
    this.calls++;
    let status: number | undefined;
    let retryAfter = 0;

    try {
      // 리다이렉트는 직접 따라가지 않도록 설정해 인증 헤더를 정부24 주소에만 전송
      const response = await fetch(url, {
        headers: { Authorization: `Infuser ${this.key}`, Accept: 'application/json' }, signal, redirect: 'manual',
      });
      status = response.status;
      retryAfter = retryAfterMs(response.headers.get('retry-after'));
      // 401, 403, 429 등 즉시 중단할 HTTP 오류는 본문 스트림도 취소해 불필요한 다운로드 방지
      if (status !== 200 && (status < 500 || status > 599)) {
        void response.body?.cancel().catch(() => undefined);
        return { reason: 'HTTP_ERROR', httpStatus: status, retryable: false, retryAfter };
      }

      // 응답 데이터 파싱
      const raw = await response.text();
      let body: unknown;
      try { body = JSON.parse(raw); } catch { /* 5xx는 본문 형식과 별개로 재시도 가능 */ }

      // HTTP 200에도 정부24 자체 실패 코드가 들어올 수 있음. 코드 22·23은 5xx에서도 재시도 중단
      if (body && typeof body === 'object' && ERROR_FIELDS.some((field) => Object.hasOwn(body, field))) {
        const envelope = body as Record<string, unknown>;
        const quota = ERROR_FIELDS.some((field) => /^(?:0?22|0?23)$/.test(String(envelope[field])));
        if (quota || status === 200) {
          return { reason: quota ? 'QUOTA_OR_KEY_ERROR' : 'API_ERROR', httpStatus: status, retryable: false, retryAfter };
        }
      }
      if (status !== 200) return { reason: 'HTTP_ERROR', httpStatus: status, retryable: true, retryAfter };
      return { body };

    } catch (error) {
      // 오류 메시지 대신 고정 코드로 기록. 시간 초과·일시 통신 장애 또는 이미 확인한 5xx는 재시도 대상으로 유지
      const timedOut = signal.aborted;
      return {
        reason: timedOut ? 'TIMEOUT' : isTemporaryNetworkError(error) ? 'NETWORK' : 'REQUEST_ERROR',
        httpStatus: status, retryable: timedOut || isTemporaryNetworkError(error) || (status !== undefined && status >= 500),
        retryAfter,
      };
    }
  }
}
