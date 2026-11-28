'use client';

import { useEffect, useRef } from 'react';
import type { IngestionRunListResponse } from '@youth-kkultong/shared';
import type { IngestionQueryState } from './use-ingestion-queries';
import { AdminListIcon } from '../admin-list-actions';
import { commitLabels, IngestionIcon, IngestionTime, statusLabels, triggerLabels } from './ingestion-display';

/** 현재 상태와 선택 상세를 유지하면서 실행 기록의 페이지 및 표시 개수 표시 */
export function IngestionRunList({ selectedId, onSelect, state, query, onQueryChange, onRetry, disabled }: {
  selectedId: string | null; onSelect(id: string): void;
  state: IngestionQueryState<IngestionRunListResponse>;
  query: { page: number; limit: number }; onQueryChange(query: { page: number; limit: number }): void;
  onRetry(): void; disabled: boolean;
}) {
  const summary = useRef<HTMLParagraphElement>(null);
  const focusResult = useRef(false);

  useEffect(() => {
    if (state.status !== 'loading' && focusResult.current) {
      summary.current?.focus({ preventScroll: true });
      focusResult.current = false;
    }
  }, [state]);

  /** 페이지 이동은 상세 선택을 바꾸지 않고 완료 후 결과 안내로 초점 이동 */
  function changePage(page: number): void {
    focusResult.current = true;
    onQueryChange({ ...query, page });
  }

  return <section className="ingestion-card" aria-labelledby="ingestion-list-heading" aria-busy={state.status === 'loading'}>
    <div className="ingestion-card-heading"><h3 id="ingestion-list-heading"><IngestionIcon name="detail" />실행 기록 목록</h3>
      <label className="ingestion-list-limit">표시 개수 <select value={query.limit} onChange={(event) => {
        onQueryChange({ page: 1, limit: Number(event.target.value) });
      }}>{[20, 50, 100].map((limit) => <option key={limit} value={limit}>{limit}건</option>)}</select></label>
    </div>
    <p ref={summary} tabIndex={-1} className="ingestion-list-summary" role="status">
      {state.status === 'loading' ? '실행 기록 목록을 확인하고 있습니다.' : state.status === 'error' ? `실행 기록 목록 조회 오류${state.data ? ` · 마지막 확인 ${state.data.pagination.page}페이지` : ''}`
        : `총 ${state.data.pagination.total.toLocaleString('ko-KR')}건 · ${query.page}페이지`}
    </p>
    {state.status === 'error' && <div role="alert"><p className="admin-error">{state.message}</p>
      <button type="button" className="admin-secondary" disabled={disabled} onClick={onRetry}><AdminListIcon name="refresh" />목록 다시 조회</button></div>}
    {state.data && (state.data.items.length === 0 ? <p className="ingestion-empty-state">실행 기록 없음</p> : <>
      <div className="admin-table-scroll"><table className="admin-data-table ingestion-history-table">
        <caption className="admin-table-caption">수집 실행 기록, 실행 ID를 누르면 상세 선택</caption>
        <thead><tr><th scope="col">접수 시각</th><th scope="col">실행 방식</th><th scope="col">실행 결과</th><th scope="col">DB 반영 여부</th><th scope="col">실행 ID</th></tr></thead>
        <tbody>{state.data.items.map((run) => <tr key={run.id} className={run.id === selectedId ? 'ingestion-selected-row' : undefined}>
          <td data-label="접수 시각"><IngestionTime value={run.acceptedAt} /></td>
          <td data-label="실행 방식">{triggerLabels[run.trigger]}</td>
          <td data-label="실행 결과"><span className={`ingestion-status-badge ingestion-${run.status.toLowerCase()}`}>{statusLabels[run.status]}</span></td>
          <td data-label="DB 반영 여부"><span className={`ingestion-status-badge ingestion-${run.commitOutcome.toLowerCase()}`}>{run.status === 'ACCEPTED' || run.status === 'RUNNING'
            ? run.commitOutcome === 'NOT_COMMITTED' ? 'DB 반영 대기' : run.commitOutcome === 'UNKNOWN' ? 'DB 반영 확인 중' : commitLabels[run.commitOutcome]
            : commitLabels[run.commitOutcome]}</span></td>
          <td data-label="실행 ID"><button type="button" className="ingestion-run-select" aria-pressed={run.id === selectedId} onClick={() => onSelect(run.id)}>
            {run.id}<span>{run.id === selectedId ? '선택한 실행' : '상세 보기'}</span>
          </button></td>
        </tr>)}</tbody>
      </table></div>
      <nav className="admin-pagination" aria-label="실행 기록 페이지">
        <button type="button" disabled={query.page <= 1} onClick={() => changePage(query.page - 1)}>이전</button>
        <span>{query.page} / {state.data.pagination.totalPages}</span>
        <button type="button" disabled={query.page >= state.data.pagination.totalPages} onClick={() => changePage(query.page + 1)}>다음</button>
      </nav>
    </>)}
  </section>;
}
