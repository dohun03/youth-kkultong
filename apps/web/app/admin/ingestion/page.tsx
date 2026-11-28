'use client';

import { useEffect, useRef, useState } from 'react';
import { ingestionRunIdSchema, ingestionRunResponseSchema, ingestionStatusResponseSchema } from '@youth-kkultong/shared';
import type { IngestionRunView, IngestionStatusResponse } from '@youth-kkultong/shared';
import { AdminListIcon } from '../admin-list-actions';
import { useAdminSession } from '../admin-session';
import { IngestionRunList } from './ingestion-run-list';
import { IngestionRunDetail } from './ingestion-run-detail';
import { IngestionIcon, IngestionTime, stageLabels, triggerLabels } from './ingestion-display';

/** 조회 중, 조회 실패와 실제 빈 결과를 구분하는 영역별 상태 */
type QueryState<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'success'; data: T };

/** 현재 상태와 기본 실행 상세를 실제 관리자 조회 API에 연결 */
export default function IngestionPage() {
  const { requireLogin } = useAdminSession();
  const [statusAttempt, setStatusAttempt] = useState(0);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [status, setStatus] = useState<QueryState<IngestionStatusResponse>>({ status: 'loading' });
  const [selection, setSelection] = useState<{ id: string | null } | null>(null);
  const [listAttempt, setListAttempt] = useState(0);
  const detailVersion = useRef(0);
  const defaultRunId = useRef<string | null>(null);
  const [detail, setDetail] = useState<QueryState<IngestionRunView | null>>({ status: 'loading' });

  useEffect(() => {
    /** 최초 주소와 뒤로/앞으로 이동에서 선택한 실행 ID 복원 */
    function restoreSelection(): void {
      const ids = new URLSearchParams(window.location.search).getAll('runId');
      detailVersion.current++;
      if (ids.length) {
        setDetail({ status: 'loading' });
        setSelection({ id: ids.length === 1 ? ids[0] : 'invalid' });
      } else setSelection({ id: defaultRunId.current });
    }
    if (new URLSearchParams(window.location.search).has('runId')) restoreSelection();
    window.addEventListener('popstate', restoreSelection);
    return () => window.removeEventListener('popstate', restoreSelection);
  }, []);

  /** 선택을 즉시 반영하고 이전 상세 응답을 무효화한 뒤 주소에 실행 ID 기록 */
  function selectRun(id: string): void {
    detailVersion.current++;
    setDetail({ status: 'loading' });
    setSelection({ id });
    const url = new URL(window.location.href);
    url.searchParams.set('runId', id);
    window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setStatus({ status: 'loading' });
    /** 실제 잠금 확인 결과를 읽고 현재 실행 또는 마지막 실행을 기본 상세로 선택 */
    async function loadStatus(): Promise<void> {
      try {
        const response = await fetch('/api/v1/admin/ingestion/status', {
          credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!active) return;
        if (response.status === 401) { requireLogin(); return; }
        if (!response.ok) throw new Error(response.status === 429 ? '요청이 많습니다. 잠시 후 다시 조회해 주세요.' : '현재 수집 상태를 불러오지 못했습니다. 수집 여부를 확인할 수 없습니다.');
        const result = ingestionStatusResponseSchema.parse(await response.json());
        if (!active) return;
        setStatus({ status: 'success', data: result });
        defaultRunId.current = (result.currentRun ?? result.lastRun)?.id ?? null;
        setSelection((previous) => previous ?? { id: defaultRunId.current });
      } catch (error) {
        // 페이지를 떠나거나 재조회한 뒤 도착한 이전 응답은 표시 상태를 변경하지 않음
        if (active) setStatus({ status: 'error', message: error instanceof Error && error.message.startsWith('요청이 많습니다.')
          ? error.message : '현재 수집 상태를 불러오지 못했습니다. 수집 여부를 확인할 수 없습니다.' });
      }
    }
    void loadStatus();
    return () => { active = false; controller.abort(); };
  }, [statusAttempt, requireLogin]);

  useEffect(() => {
    if (selection === null) return;
    if (selection.id === null) { setDetail({ status: 'success', data: null }); return; }
    const runId = selection.id;
    if (!ingestionRunIdSchema.safeParse(runId).success) {
      setDetail({ status: 'error', message: '실행 ID 형식이 올바르지 않습니다. 목록에서 실행을 선택해 주세요.' });
      return;
    }
    const version = ++detailVersion.current;
    const controller = new AbortController();
    let active = true;
    setDetail({ status: 'loading' });
    /** 상태 응답의 기본 실행 ID로 상세 API를 다시 읽어 확정 집계와 실패 원인을 표시 */
    async function loadDetail(): Promise<void> {
      try {
        const response = await fetch(`/api/v1/admin/ingestion/runs/${runId}`, {
          credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!active || version !== detailVersion.current) return;
        if (response.status === 401) { requireLogin(); return; }
        if (response.status === 404) { setDetail({ status: 'error', message: '실행 기록을 찾을 수 없습니다.' }); return; }
        if (!response.ok) throw new Error(response.status === 429 ? '요청이 많습니다. 잠시 후 다시 조회해 주세요.' : '실행 상세를 불러오지 못했습니다.');
        const result = ingestionRunResponseSchema.parse(await response.json());
        if (result.run.id !== runId) throw new Error('실행 ID 응답 오류');
        if (active && version === detailVersion.current) setDetail({ status: 'success', data: result.run });
      } catch (error) {
        if (active && version === detailVersion.current) setDetail({ status: 'error', message: error instanceof Error && error.message.startsWith('요청이 많습니다.')
          ? error.message : '실행 상세를 불러오지 못했습니다. 다시 조회해 주세요.' });
      }
    }
    void loadDetail();
    return () => { active = false; controller.abort(); };
  }, [selection, detailAttempt, requireLogin]);

  const current = status.status === 'success' ? status.data : null;
  return <section className="admin-ingestion" aria-labelledby="ingestion-heading">
    <div className="admin-list-heading ingestion-page-heading"><div><h2 id="ingestion-heading">수집 운영</h2>
      <p className="admin-description">전체 정책 수집의 실행 상태와 DB 반영 결과를 확인합니다. 신규와 변경 내용은 검수 후 공개됩니다.</p></div>
      <button type="button" className="admin-secondary" disabled={status.status === 'loading'} onClick={() => { setStatusAttempt((value) => value + 1); setDetailAttempt((value) => value + 1); setListAttempt((value) => value + 1); }}><AdminListIcon name="refresh" />새로고침</button>
    </div>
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
        <button type="button" className="admin-secondary" onClick={() => setStatusAttempt((value) => value + 1)}>현재 상태 다시 조회</button></div>}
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
      {selection === null && status.status === 'error' ? <p>현재 상태 조회 후 기본 실행을 선택할 수 있습니다.</p>
        : detail.status === 'loading' ? <p role="status">실행 상세를 확인하고 있습니다.</p>
          : detail.status === 'error' ? <div role="alert"><p className="admin-error">{detail.message}</p>
            <button type="button" className="admin-secondary" onClick={() => setDetailAttempt((value) => value + 1)}>실행 상세 다시 조회</button></div>
            : detail.data === null ? <div className="ingestion-empty-state"><p>실행 기록 없음</p><span>수집 실행이 기록되면 결과와 반영 여부를 확인할 수 있습니다.</span></div> : <IngestionRunDetail run={detail.data} />}
    </section>
    <IngestionRunList selectedId={selection?.id ?? null} onSelect={selectRun} attempt={listAttempt} />
  </section>;
}
