import { z } from 'zod';
import { gov24Endpoints } from '@youth-kkultong/shared';
import type { Gov24Endpoint, JsonValue, SafeIngestionFailure } from '@youth-kkultong/shared';

export { gov24Endpoints };
export const GOV24_PAGE_SIZE = 1000;
/** 엔드포인트 응답의 data 배열에 들어 있는 원본 한 행 */
export type Gov24Row = Record<string, JsonValue>;
/** 같은 서비스 ID의 목록·상세·지원조건 행을 엔드포인트 이름 아래 보존한 원본 */
export type Gov24RawPolicy = Record<Gov24Endpoint, Gov24Row>;

/** 외부 응답 원문을 노출하지 않고 실패 단계, 코드, 엔드포인트, 페이지를 전달하는 오류 */
export class Gov24Error extends Error {
  constructor(readonly failure: SafeIngestionFailure) {
    super(`정부24 수집에 실패했습니다 (${failure.reason}).`);
    this.name = 'Gov24Error';
  }
}

const count = z.number().int().nonnegative();
// 페이지 정보와 행 배열부터 검사. 행에 들어가는 필드는 엔드포인트마다 다를 수 있음
const pageSchema = z.looseObject({
  page: count,
  perPage: count,
  totalCount: count,
  matchCount: count,
  currentCount: count,
  data: z.array(z.record(z.string(), z.json())),
});

/** 페이지 묶음의 메타 정보와 각 행의 필수 필드를 검사한 뒤 원문 반환 */
export function validateGov24Page(
  body: unknown, endpoint: Gov24Endpoint, pageNum: number, attempts: number, expectedTotal?: number,
) {
  /** 페이지 검사 실패를 같은 단계로 기록하고 재시도에 사용한 횟수도 함께 남김 */
  const fail = (reason: string): never => {
    throw new Gov24Error({ stage: 'PAGE_VALIDATION', reason, endpoint, pageNum, attempts });
  };
  const parsed = pageSchema.safeParse(body);
  if (!parsed.success) return fail('INVALID_RESPONSE');
  const page = parsed.data;
  // 응답이 요청한 페이지인지 확인. 검색 조건 없는 전수 조회이므로 전체 건수와 조건에 맞는 건수도 일치해야 함
  if (page.page !== pageNum || page.perPage !== GOV24_PAGE_SIZE) fail('INVALID_PAGE');
  if (page.totalCount !== page.matchCount) fail('MATCH_COUNT_MISMATCH');
  // 다음 페이지와 첫 페이지 재조회는 최초 응답의 총수와 대조. 수집 도중 총수가 달라지면 중단
  if (expectedTotal !== undefined && expectedTotal !== page.totalCount) fail('TOTAL_COUNT_CHANGED');
  // 예를 들어 총 1,201건이면 1쪽 1,000건, 2쪽 201건, 3쪽 0건. 이 값과 서버 집계 및 실제 배열 길이를 대조
  const expectedLength = Math.min(GOV24_PAGE_SIZE, Math.max(0, page.totalCount - (pageNum - 1) * GOV24_PAGE_SIZE));
  if (page.currentCount !== page.data.length || page.currentCount !== expectedLength) fail('PAGE_COUNT_MISMATCH');
  // 서비스 ID는 세 엔드포인트의 행을 결합하는 기준이라 모든 행에 필수. 표시 제목으로 쓰는 목록 제목도 필수
  for (const row of page.data) {
    const id = row['서비스ID'];
    if (typeof id !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(id)) fail('INVALID_SERVICE_ID');
    const title = row['서비스명'];
    if (endpoint === 'serviceList' && (typeof title !== 'string' || title.trim().length === 0)) fail('INVALID_TITLE');
  }
  // 구조 검사에 통과한 원본 객체를 반환해 출처가 준 필드와 값을 받은 형태 그대로 보존
  return body as typeof page;
}
