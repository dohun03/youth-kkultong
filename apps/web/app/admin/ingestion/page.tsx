'use client';

import { useEffect, useRef, useState } from 'react';
import { AdminListIcon } from '../admin-list-actions';
import { useIngestionQueries } from './use-ingestion-queries';
import { useIngestionRequest } from './use-ingestion-request';
import { IngestionRunList } from './ingestion-run-list';
import { IngestionRunDetail } from './ingestion-run-detail';
import { IngestionIcon, IngestionTime, stageLabels, triggerLabels } from './ingestion-display';

/** 현재 상태와 과거 선택을 유지하며 수집 조회 화면 표시 */
export default function IngestionPage() {
  const [selection, setSelection] = useState<{ id: string | null } | null>(null);
  const request = useIngestionRequest();
  const { status, detail, list, query, setQuery, selectedId, busy, retryAt, refresh } = useIngestionQueries(selection, request);
  const defaultRunId = useRef<string | null>(null);
  if (status.status === 'success') defaultRunId.current = (status.data.currentRun ?? status.data.lastRun)?.id ?? null;

  useEffect(() => {
    /** 최초 주소와 뒤로/앞으로 이동에서 선택한 실행 ID 복원 */
    function restoreSelection(): void {
      const ids = new URLSearchParams(window.location.search).getAll('runId');
      if (ids.length) {
        setSelection({ id: ids.length === 1 ? ids[0] : 'invalid' });
      } else setSelection({ id: defaultRunId.current });
    }
    if (new URLSearchParams(window.location.search).has('runId')) restoreSelection();
    window.addEventListener('popstate', restoreSelection);
    return () => window.removeEventListener('popstate', restoreSelection);
  }, []);

  /** 선택을 즉시 반영하고 이전 상세 응답을 무효화한 뒤 주소에 실행 ID 기록 */
  function selectRun(id: string): void {
    setSelection({ id });
    const url = new URL(window.location.href);
    url.searchParams.set('runId', id);
    window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  const current = status.status === 'success' ? status.data : null;
  const canSubmit = request.ready && !request.storageError && !request.submitting && !busy && !retryAt
    && current?.isRunning === false && current.currentRun === null && current.activityWarning === null;

  /** 접수 성공은 상세와 첫 페이지로 연결하고 실패도 같은 요청의 상태 재확인으로 연결 */
  async function start(): Promise<void> {
    if (!canSubmit) return;
    const run = await request.submit();
    if (run) selectRun(run.id);
    setQuery({ ...query, page: run ? 1 : query.page });
  }
  return <section className="admin-ingestion" aria-labelledby="ingestion-heading">
    <div className="admin-list-heading ingestion-page-heading"><div><h2 id="ingestion-heading">수집 운영</h2>
      <p className="admin-description">전체 정책 수집의 실행 상태와 DB 반영 결과를 확인합니다. 신규와 변경 내용은 검수 후 공개됩니다.</p></div>
      <div className="admin-list-actions">
        {!request.requestId && <button type="button" className="admin-search-button" disabled={!canSubmit} onClick={() => void start()}>{request.submitting ? '접수 중' : '수집 시작'}</button>}
        <button type="button" className="admin-secondary" disabled={busy || retryAt > 0} onClick={refresh}><AdminListIcon name="refresh" />새로고침</button>
      </div>
    </div>
    {(request.requestId || request.message || request.storageError) && <section className="ingestion-card" aria-label="수집 요청 확인" aria-busy={request.submitting}>
      <h3>수집 요청 확인</h3>
      {request.submitting && <p role="status">접수 중</p>}
      {request.message && <p role="status">{request.message}</p>}
      {request.requestId && <>
        <p>원래 요청 ID: <span className="ingestion-id">{request.requestId}</span></p>
        <div className="admin-list-actions">
          <button type="button" className="admin-secondary" disabled={busy || retryAt > 0 || request.submitting} onClick={refresh}>원래 요청 다시 확인</button>
          {request.requestedRun && <button type="button" className="admin-secondary" onClick={() => selectRun(request.requestedRun!.id)}>원래 요청 실행 보기</button>}
          {!request.requestedRun && <button type="button" className="admin-secondary" disabled={!canSubmit} onClick={() => void start()}>같은 요청으로 접수 재시도</button>}
        </div>
      </>}
      {request.storageError && <div role="alert"><p className="admin-error">{request.storageError}</p>
        <button type="button" className="admin-secondary" disabled={request.submitting} onClick={() => { request.restore(); refresh(); }}>저장소 확인 다시 시도</button></div>}
    </section>}
    {retryAt > 0 && <p role="status" className="admin-error">요청이 많습니다. 서버가 안내한 대기 시간이 지난 뒤 다시 조회합니다.</p>}
    <section className="ingestion-card" aria-labelledby="ingestion-current-heading" aria-busy={status.status === 'loading'}>
      <div className="ingestion-card-heading"><h3 id="ingestion-current-heading"><IngestionIcon name="activity" />현재 수집 상태</h3>
        {current && <span className={`ingestion-status-badge ${current.isRunning === null || current.activityWarning ? 'ingestion-unknown'
          : current.isRunning ? 'ingestion-running' : 'ingestion-idle'}`}>
          <IngestionIcon name={current.isRunning === null || current.activityWarning ? 'warning' : current.isRunning ? 'activity' : 'clock'} />{current.isRunning === null || current.activityWarning === 'STATE_UNVERIFIED' ? '현재 수집 여부 확인 불가'
            : current.activityWarning === 'LOCK_WITHOUT_RUN' ? '수집 잠금 사용 중, 실행 정보 확인 중'
              : current.isRunning ? '수집 중' : '수집 대기 중'}
        </span>}
      </div>
      {status.status === 'loading' && <p role="status">현재 수집 상태를 확인하고 있습니다.</p>}
      {status.status === 'error' && <div role="alert"><p className="admin-error">{status.message}</p>
        <button type="button" className="admin-secondary" disabled={busy || retryAt > 0} onClick={refresh}>현재 상태 다시 조회</button></div>}
      {current && <>
        <dl className="ingestion-facts ingestion-current-facts">
          <div className="ingestion-wide"><dt>현재 실행 ID</dt><dd>{current.currentRun ? <span className="ingestion-id">{current.currentRun.id}</span>
            : <span className={current.isRunning === false ? 'ingestion-empty' : 'ingestion-unverified'}>{current.isRunning === false ? '현재 실행 없음' : '실행 정보 확인 불가'}</span>}</dd></div>
          {current.currentRun && <><div><dt>실행 방식</dt><dd>{current.currentRun ? triggerLabels[current.currentRun.trigger] : <span className="ingestion-empty">실행 정보 없음</span>}</dd></div>
          <div><dt>시작 시각</dt><dd><IngestionTime value={current.currentRun?.startedAt ?? null} empty={current.currentRun?.status === 'ACCEPTED' ? '시작 대기 중' : '시작 기록 없음'} /></dd></div>
          <div><dt>마지막 확인 단계</dt><dd>{current.currentRun ? stageLabels[current.currentRun.stage] : <span className="ingestion-empty">확인된 단계 없음</span>}</dd></div>
          </>}<div><dt>마지막 정상 수집 시각</dt><dd><IngestionTime value={current.lastSuccessfulRun?.collectedAt ?? null} empty="정상 수집 기록 없음" /></dd></div>
          <div><dt>상태 확인 시각</dt><dd><IngestionTime value={current.checkedAt} /></dd></div>
        </dl>
        <p className="ingestion-card-note">현재 단계는 진행률이 아닌 마지막 서버 확인 정보입니다.</p>
      </>}
    </section>
    <section className="ingestion-card" aria-labelledby="ingestion-detail-heading" aria-busy={detail.status === 'loading' && status.status !== 'error'}>
      <div className="ingestion-card-heading"><h3 id="ingestion-detail-heading"><IngestionIcon name="detail" />선택한 실행 상세</h3></div>
      {selectedId === null && status.status === 'error' ? <p>현재 상태 조회 후 기본 실행을 선택할 수 있습니다.</p>
        : detail.status === 'loading' ? <p role="status">실행 상세를 확인하고 있습니다.</p>
          : detail.status === 'error' ? <div role="alert"><p className="admin-error">{detail.message}</p>
            <button type="button" className="admin-secondary" disabled={busy || retryAt > 0} onClick={refresh}>실행 상세 다시 조회</button>{detail.data && <><p className="ingestion-card-note">아래는 마지막으로 확인한 상세입니다.</p><IngestionRunDetail run={detail.data} /></>}</div>
            : detail.data === null ? <div className="ingestion-empty-state"><p>실행 기록 없음</p><span>수집 실행이 기록되면 결과와 반영 여부를 확인할 수 있습니다.</span></div> : <IngestionRunDetail run={detail.data} />}
    </section>
    <IngestionRunList selectedId={selectedId} onSelect={selectRun} state={list} query={query} onQueryChange={setQuery} onRetry={refresh} disabled={busy || retryAt > 0} />
  </section>;
}
