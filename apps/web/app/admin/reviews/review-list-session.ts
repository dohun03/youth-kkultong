import type { ReviewImportance, ReviewKind, ReviewSort } from '@youth-kkultong/shared';

/** 검수 목록에서 서버에 적용한 검색과 페이지 조건 */
export interface ReviewQuery {
  keyword: string; kind: ReviewKind | ''; importance: ReviewImportance | '';
  sort: ReviewSort; page: number; limit: number;
}

const storageKey = 'youth-kkultong:admin:review-list:v1';
export const defaultReviewQuery: ReviewQuery = {
  keyword: '', kind: '', importance: '', sort: 'IMPORTANCE', page: 1, limit: 20,
};

/** 탭에 저장된 조건을 검사하고 손상된 값은 기본 조건으로 복원 */
export function restoreReviewQuery(): ReviewQuery {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null');
    if (!value || value.version !== 1
      || typeof value.keyword !== 'string' || value.keyword.trim().length > 100
      || ![null, 'NEW', 'CHANGED'].includes(value.kind)
      || ![null, 'HIGH', 'NORMAL', 'LOW'].includes(value.importance)
      || !['IMPORTANCE', 'OLDEST', 'NEWEST'].includes(value.sort)
      || ![20, 50, 100].includes(value.limit)
      || !Number.isSafeInteger(value.page) || value.page < 1
      || !Number.isSafeInteger(value.page * value.limit)) return { ...defaultReviewQuery };
    return { keyword: value.keyword.trim(), kind: value.kind ?? '',
      importance: value.kind === 'NEW' ? '' : value.importance ?? '',
      sort: value.sort, page: value.page, limit: value.limit };
  } catch {
    // 저장소 차단이나 손상된 JSON이 목록 탐색을 막지 않도록 기본 조건 사용
    return { ...defaultReviewQuery };
  }
}

/** 입력 초안과 결과를 제외한 적용 조건만 탭에 저장 */
export function saveReviewQuery(query: ReviewQuery): void {
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify({ version: 1, ...query,
      kind: query.kind || null, importance: query.importance || null }));
  } catch {
    // 저장 공간 부족이나 접근 차단 시에도 현재 화면의 메모리 조건으로 계속 탐색
  }
}

/** 인증 종료 시 현재 탭의 검수 탐색 조건을 제거 */
export function clearReviewQuery(): void {
  try { window.sessionStorage.removeItem(storageKey); }
  catch {
    // 저장소 접근이 차단되어도 보호 화면과 인증 메모리 정리는 계속 진행
  }
}
