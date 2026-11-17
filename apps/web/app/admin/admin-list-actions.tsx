/** 관리자 목록의 검색, 초기화와 재조회에 사용하는 선 아이콘 */
export function AdminListIcon({ name }: { name: 'search' | 'reset' | 'refresh' }) {
  return <svg className="admin-button-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {name === 'search' ? <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></>
      : name === 'reset' ? <path d="m6 6 12 12M18 6 6 18" />
        : <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17" /></>}
  </svg>;
}

/** 검색 조건과 독립된 위치에 초기화와 새로고침 버튼을 항상 같은 순서로 표시 */
export function AdminListActions({ onReset, onRefresh, canReset, refreshing }: {
  onReset(): void; onRefresh(): void; canReset: boolean; refreshing: boolean;
}) {
  return <div className="admin-list-actions">
    <button type="button" className="admin-secondary admin-reset" onClick={onReset} disabled={!canReset}>
      <AdminListIcon name="reset" />조건 초기화</button>
    <button type="button" className="admin-secondary" onClick={onRefresh} disabled={refreshing}>
      <AdminListIcon name="refresh" />새로고침</button>
  </div>;
}
