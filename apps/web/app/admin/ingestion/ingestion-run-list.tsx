'use client';

import { useEffect, useRef, useState } from 'react';
import { ingestionRunListResponseSchema } from '@youth-kkultong/shared';
import type { IngestionRunListResponse } from '@youth-kkultong/shared';
import { useAdminSession } from '../admin-session';
import { AdminListIcon } from '../admin-list-actions';
import { commitLabels, IngestionIcon, IngestionTime, statusLabels, triggerLabels } from './ingestion-display';

/** 영역별로 조회 중, 빈 결과와 오류를 구분 */
type ListState = { status: 'loading' } | { status: 'error'; message: string }
  | { status: 'success'; data: IngestionRunListResponse };

/** 현재 상태와 선택 상세를 유지하면서 실행 기록의 페이지 및 표시 개수 조회 */
export function IngestionRunList({ selectedId, onSelect, attempt }: {
  selectedId: string | null; onSelect(id: string): void; attempt: number;
}) {
  const { requireLogin } = useAdminSession();
  const [query, setQuery] = useState({ page: 1, limit: 20 });
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<ListState>({ status: 'loading' });
  const corrected = useRef(false);
  const summary = useRef<HTMLParagraphElement>(null);
  const focusResult = useRef(false);

  useEffect(() => { corrected.current = false; }, [attempt]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ status: 'loading' });
    /** 요청 페이지와 건수를 검사하고 초과 페이지는 한 번만 유효 페이지로 복구 */
    async function load(): Promise<void> {
      try {
        const params = new URLSearchParams({ page: String(query.page), limit: String(query.limit) });
        const response = await fetch(`/api/v1/admin/ingestion/runs?${params}`, {
          credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!active) return;
        if (response.status === 401) { requireLogin(); return; }
        if (!response.ok) throw new Error(response.status === 429 ? '요청이 많습니다. 잠시 후 다시 조회해 주세요.' : '실행 기록 목록을 불러오지 못했습니다.');
        const data = ingestionRunListResponseSchema.parse(await response.json());
        if (!active) return;
        const { pagination } = data;
        if (pagination.page !== query.page || pagination.limit !== query.limit
          || pagination.totalPages !== Math.ceil(pagination.total / query.limit) || data.items.length > query.limit) throw new Error('목록 응답 오류');
        if (pagination.total > 0 && query.page > pagination.totalPages && !corrected.current) {
          corrected.current = true;
          setQuery((previous) => ({ ...previous, page: pagination.totalPages }));
          return;
        }
        setState({ status: 'success', data });
      } catch (error) {
        if (active) setState({ status: 'error', message: error instanceof Error && error.message.startsWith('요청이 많습니다.')
          ? error.message : '실행 기록 목록을 불러오지 못했습니다. 다시 조회해 주세요.' });
      }
    }
    void load();
    return () => { active = false; controller.abort(); };
  }, [query, retry, attempt, requireLogin]);

  useEffect(() => {
    if (state.status !== 'loading' && focusResult.current) {
      summary.current?.focus({ preventScroll: true });
      focusResult.current = false;
    }
  }, [state]);

  /** 페이지 이동은 상세 선택을 바꾸지 않고 완료 후 결과 안내로 초점 이동 */
  function changePage(page: number): void {
    corrected.current = false;
    focusResult.current = true;
    setQuery((previous) => ({ ...previous, page }));
  }

  return <section className="ingestion-card" aria-labelledby="ingestion-list-heading" aria-busy={state.status === 'loading'}>
    <div className="ingestion-card-heading"><h3 id="ingestion-list-heading"><IngestionIcon name="detail" />실행 기록 목록</h3>
      <label className="ingestion-list-limit">표시 개수 <select value={query.limit} onChange={(event) => {
        corrected.current = false; setQuery({ page: 1, limit: Number(event.target.value) });
      }}>{[20, 50, 100].map((limit) => <option key={limit} value={limit}>{limit}건</option>)}</select></label>
    </div>
    <p ref={summary} tabIndex={-1} className="ingestion-list-summary" role="status">
      {state.status === 'loading' ? '실행 기록 목록을 확인하고 있습니다.' : state.status === 'error' ? '실행 기록 목록 조회 오류'
        : `총 ${state.data.pagination.total.toLocaleString('ko-KR')}건 · ${query.page}페이지`}
    </p>
    {state.status === 'error' && <div role="alert"><p className="admin-error">{state.message}</p>
      <button type="button" className="admin-secondary" onClick={() => { corrected.current = false; setRetry((value) => value + 1); }}><AdminListIcon name="refresh" />목록 다시 조회</button></div>}
    {state.status === 'success' && (state.data.items.length === 0 ? <p className="ingestion-empty-state">실행 기록 없음</p> : <>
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
