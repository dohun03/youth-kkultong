import { parseEnvironment } from '../../../src/common/environment';
import { Gov24Client } from '../../../src/modules/ingestion/sources/gov24/gov24.client';
import type { Gov24Row } from '../../../src/modules/ingestion/sources/gov24/gov24-page';

jest.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

const endpoints = ['serviceList', 'serviceDetail', 'supportConditions'];
const defaultRow = { 서비스ID: '001Ab', 서비스명: '지원 정책', 조회수: 5 };
const pageFor = (page: number, data: Gov24Row[], totalCount = 1, matchCount = totalCount) => ({
  page, perPage: 1000, totalCount, matchCount, currentCount: data.length, data,
});

/** 기본 페이지와 빈 다음 페이지를 공통 응답으로 구성 */
function response(url: URL, row = defaultRow) {
  const pageNum = Number(url.searchParams.get('page'));
  return Response.json(pageFor(pageNum, pageNum === 1 ? [row] : []));
}

/** 실제 호출마다 시도 시각과 경로를 수집 */
function setup(fetchPage: (url: URL, call: number, options?: RequestInit) => Response | Promise<Response>, key = 'ab%2Bc%3D') {
  const calls: { endpoint: string; page: number; at: number }[] = [];
  const transport = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const url = new URL(input as URL);
    calls.push({ endpoint: url.pathname.split('/').at(-1)!, page: Number(url.searchParams.get('page')), at: performance.now() });
    return fetchPage(url, calls.length, options);
  });
  const client = new Gov24Client(parseEnvironment({ DATABASE_URL: 'postgres://test@localhost/test', GOV24_API_KEY: key }));
  return { calls, transport, client };
}

/** 제한 시간과 재시도는 가상 시간으로 진행하여 실제 대기 시간을 제거 */
async function outcome(client: Gov24Client) {
  const pending = client.collectPolicies().catch((error: unknown) => error);
  await jest.runAllTimersAsync();
  return pending;
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('세 첫 페이지를 먼저 받고 빈 페이지와 첫 페이지 재조회 후 ID를 보존해 결합한다', async () => {
  const { client, calls } = setup((url, call, options) => {
    expect(url.origin).toBe('https://api.odcloud.kr');
    expect(url.searchParams.get('perPage')).toBe('1000');
    expect(url.searchParams.get('returnType')).toBe('JSON');
    expect(options?.headers).toMatchObject({ Authorization: 'Infuser ab+c=' });
    expect(options?.redirect).toBe('manual');
    return response(url, call === 5 ? { ...defaultRow, 조회수: 6 } : defaultRow);
  });
  await expect(outcome(client)).resolves.toEqual([{
    serviceList: defaultRow, serviceDetail: defaultRow, supportConditions: defaultRow,
  }]);
  expect(calls.map(({ endpoint, page }) => [endpoint, page])).toEqual([
    ...endpoints.map((endpoint) => [endpoint, 1]),
    ...endpoints.flatMap((endpoint) => [[endpoint, 2], [endpoint, 1]]),
  ]);
  expect(calls.map(({ at }) => at)).toEqual(Array.from({ length: 9 }, (_item, i) => i * 3000));
});

it.each(['', ' ', 'abc\n', '%0Dabc', '%ZZ'])('외부 호출 전 안전하지 않은 키를 거부한다: %j', async (key) => {
  const { client, transport } = setup((url) => response(url), key);
  await expect(outcome(client)).resolves.toMatchObject({ failure: { stage: 'API', reason: 'INVALID_API_KEY' } });
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  ['누락 제목', 1, 'INVALID_TITLE', pageFor(1, [{ 서비스ID: 'abc' }])],
  ['공백 ID', 1, 'INVALID_SERVICE_ID', pageFor(1, [{ ...defaultRow, 서비스ID: '001Ab ' }])],
  ['정상 봉투 없음', 1, 'INVALID_RESPONSE', { data: [] }],
  ['요청 페이지 불일치', 1, 'INVALID_PAGE', pageFor(2, [defaultRow])],
  ['같지 않은 총계', 1, 'MATCH_COUNT_MISMATCH', pageFor(1, [defaultRow], 2, 1)],
  ['정수 범위 초과', 1, 'INVALID_RESPONSE', pageFor(1, [defaultRow], Number.MAX_SAFE_INTEGER + 1)],
  ['다음 페이지 총계 변경', 4, 'TOTAL_COUNT_CHANGED', pageFor(2, [], 2)],
  ['빈 다음 페이지에 데이터', 4, 'PAGE_COUNT_MISMATCH', pageFor(2, [defaultRow])],
  ['첫 페이지 변경', 5, 'FIRST_PAGE_CHANGED', pageFor(1, [{ ...defaultRow, 서비스명: '교체된 제목' }])],
  ['같은 크기의 다른 ID 집합', 2, 'SERVICE_ID_SET_MISMATCH', pageFor(1, [{ ...defaultRow, 서비스ID: 'ABC' }])],
  ['출처별 총계 불일치', 2, 'ENDPOINT_COUNT_MISMATCH', pageFor(1, [], 0)],
])('%s이면 같은 실행의 전체 수집을 차단한다', async (_label, affectedCall, reason, body) => {
  const { client, calls } = setup((url, call) => {
    if (reason === 'SERVICE_ID_SET_MISMATCH' && call === 7) return Response.json(body);
    return call === affectedCall ? Response.json(body) : response(url);
  });
  await expect(outcome(client)).resolves.toMatchObject({
    failure: { reason },
  });
  expect(calls.length).toBeLessThanOrEqual(9);
});

it('세 기능의 카운트가 한도 내에서 동일해도 다른 페이지의 ID 중복을 거부한다', async () => {
  const data = Array.from({ length: 1000 }, (_item, i) => ({ ...defaultRow, 서비스ID: `R${i}` }));
  const { client, calls } = setup((_url, call) => Response.json(
    call === 4 ? pageFor(2, [data[0]], 1001) : pageFor(1, data, 1001),
  ));
  await expect(outcome(client)).resolves.toMatchObject({
    failure: { reason: 'DUPLICATE_SERVICE_ID', endpoint: 'serviceList', pageNum: 2 },
  });
  expect(calls).toHaveLength(4);
});

it('카운트가 0인 세 원본을 정책 누락으로 반영하지 않는다', async () => {
  const { client, calls } = setup(() => Response.json(pageFor(1, [], 0)));
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'EMPTY_COLLECTION' } });
  expect(calls).toHaveLength(3);
});

it.each([
  [401, {}, 'HTTP_ERROR'], [403, {}, 'HTTP_ERROR'], [429, {}, 'HTTP_ERROR'],
  [200, { code: '22' }, 'QUOTA_OR_KEY_ERROR'], [503, { errCd: '23' }, 'QUOTA_OR_KEY_ERROR'],
  [200, { errCd: '12' }, 'API_ERROR'], [201, {}, 'HTTP_ERROR'],
])('HTTP %d 오류의 재시도 불가 상태를 처리한다', async (httpStatus, body, reason) => {
  const { client, calls } = setup(() => Response.json(body, { status: httpStatus }));
  await expect(outcome(client)).resolves.toMatchObject({ failure: { httpStatus, reason, attempts: 1 } });
  expect(calls).toHaveLength(1);
});

it('정부24는 같은 페이지를 다시 요청할 때만 직전 실패와 요청 위치를 전달한다', async () => {
  const { client } = setup((url, call) => call === 1 ? new Response(null, { status: 503 }) : response(url));
  const observer = jest.fn().mockResolvedValue(undefined);
  const pending = client.collectPolicies(observer);
  await jest.runAllTimersAsync();
  await expect(pending).resolves.toHaveLength(1);

  const first = { endpoint: 'serviceList', pageNum: 1, attempts: 1 };
  expect(observer).toHaveBeenNthCalledWith(1, first);
  expect(observer).toHaveBeenNthCalledWith(2, {
    ...first, attempts: 2,
    previousFailure: { ...first, stage: 'API', reason: 'HTTP_ERROR', httpStatus: 503 },
  });
  expect(observer).toHaveBeenNthCalledWith(3, { endpoint: 'serviceDetail', pageNum: 1, attempts: 1 });
});

it('시도 기록과 경고 출력이 모두 실패해도 정부24 호출 순서와 대기 간격을 유지한다', async () => {
  const { client, calls } = setup((url) => response(url));
  const observer = jest.fn().mockRejectedValueOnce(new Error('진단 기록 실패'));
  const warning = jest.spyOn(process.stderr, 'write').mockImplementationOnce(() => { throw new Error('출력 실패'); });
  const pending = client.collectPolicies(observer);
  await jest.runAllTimersAsync();
  await expect(pending).resolves.toHaveLength(1);
  expect(warning).toHaveBeenCalledWith('수집 진단 경고 PAGE_ATTEMPT_LOG_FAILED\n');
  expect(calls.map(({ at }) => at)).toEqual(Array.from({ length: 9 }, (_, index) => index * 3000));
});

it('일시 장애만 재시도하고 Retry-After와 3초·6초 중 큰 값을 적용한다', async () => {
  const { client, calls } = setup((url, call) => {
    if (call === 1) return new Response(null, { status: 503, headers: { 'Retry-After': '8' } });
    if (call === 2) throw new TypeError('origin 오류 원문', { cause: { code: 'ECONNRESET' } });
    return response(url);
  });
  await expect(outcome(client)).resolves.toHaveLength(1);
  expect(calls.slice(0, 4).map(({ at }) => at)).toEqual([0, 8000, 14000, 17000]);
});

it('유효한 HTTP 날짜의 Retry-After를 적용한다', async () => {
  const { client, calls } = setup((url, call) => call === 1
    ? new Response(null, { status: 503, headers: { 'Retry-After': new Date(Date.now() + 5000).toUTCString() } })
    : response(url));
  await expect(outcome(client)).resolves.toHaveLength(1);
  expect(calls[1].at).toBe(5000);
});

it('60초보다 긴 Retry-After에서 즉시 중단한다', async () => {
  const { client, calls } = setup(() => new Response(null, { status: 503, headers: { 'Retry-After': '61' } }));
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'RETRY_AFTER_LIMIT' } });
  expect(calls).toHaveLength(1);
});

it('일시 오류 코드가 확인되지 않은 요청은 재시도하지 않는다', async () => {
  const { client, calls } = setup(() => { throw new TypeError('인증서 오류', { cause: { code: 'CERT_HAS_EXPIRED' } }); });
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'REQUEST_ERROR' } });
  expect(calls).toHaveLength(1);
});

it('헤더 또는 본문 시간 초과는 건당 30초, 최대 3회로 제한한다', async () => {
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const { client, calls } = setup((_url, call, options) => {
    const rejectAtAbort = (_resolve: (data: never) => void, reject: (reason?: unknown) => void) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
    };
    if (call === 1) return new Promise(rejectAtAbort);
    const body = new ReadableStream({ start(controller) {
      options?.signal?.addEventListener('abort', () => controller.error(options.signal?.reason));
    } });
    return new Response(body);
  });
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'TIMEOUT', attempts: 3 } });
  expect(calls.map(({ at }) => at)).toEqual([0, 33000, 69000]);
  expect(timeout.mock.calls).toEqual([[30000], [30000], [30000]]);
});

it('남은 예정 호출이 60회를 넘으면 세 첫 페이지만 요청한다', async () => {
  const data = Array.from({ length: 1000 }, (_item, i) => ({ ...defaultRow, 서비스ID: `R${i}` }));
  const { client, calls } = setup(() => Response.json(pageFor(1, data, 18001)));
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'CALL_LIMIT' } });
  expect(calls).toHaveLength(3);
});

it('재시도까지 60회에 도달하면 추가 호출을 차단한다', async () => {
  const data = Array.from({ length: 1000 }, (_item, i) => ({ ...defaultRow, 서비스ID: `R${i}` }));
  const { client, calls } = setup((url, call) => {
    const page = Number(url.searchParams.get('page'));
    if (call === 4 || call === 5) return new Response(null, { status: 503 });
    return Response.json(pageFor(page, page > 18 ? [] : data.map((row) => ({
      ...row, 서비스ID: `${page}${row.서비스ID}`,
    })), 18000));
  });
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'CALL_LIMIT' } });
  expect(calls).toHaveLength(60);
});

it('재시도나 응답 지연 누적 중 전체 시간 상한을 지킨다', async () => {
  const data = Array.from({ length: 1000 }, (_item, i) => ({ ...defaultRow, 서비스ID: `R${i}` }));
  const { client, calls } = setup(async (url) => {
    await new Promise((resolve) => setTimeout(resolve, 29000));
    const page = Number(url.searchParams.get('page'));
    return Response.json(pageFor(page, page > 18 ? [] : data.map((row) => ({
      ...row, 서비스ID: `${page}${row.서비스ID}`,
    })), 18000));
  });
  await expect(outcome(client)).resolves.toMatchObject({ failure: { reason: 'RUN_TIME_LIMIT' } });
  expect(calls).toHaveLength(29);
  expect(calls.at(-1)!.at).toBeLessThan(900_000);
});
