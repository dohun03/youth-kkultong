'use client';

import { useEffect, useRef, useState } from 'react';
import { ingestionRunIdSchema, ingestionRunResponseSchema, ingestionRunListResponseSchema, ingestionStatusResponseSchema } from '@youth-kkultong/shared';
import type { IngestionRunView, IngestionRunListResponse, IngestionStatusResponse } from '@youth-kkultong/shared';
import { useAdminSession } from '../admin-session';

/** 마지막 표시를 보존하면서 영역별 조회 중과 조회 실패를 구분 */
export type IngestionQueryState<T> = { status: 'loading'; data?: T }
  | { status: 'error'; message: string; data?: T } | { status: 'success'; data: T };

/** 현재 상태, 선택 상세와 목록을 한 주기로 조회하고 모든 응답 후 다음 주기 예약 */
export function useIngestionQueries(selection: { id: string | null } | null, request: {
  ready: boolean; requestId: string | null; observeStatus(status: IngestionStatusResponse | null): boolean;
}) {
  const { ready, requestId, observeStatus } = request;
  const { requireLogin } = useAdminSession();
  const [query, setQuery] = useState({ page: 1, limit: 20 });
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<IngestionQueryState<IngestionStatusResponse>>({ status: 'loading' });
  const [detail, setDetail] = useState<IngestionQueryState<IngestionRunView | null>>({ status: 'loading' });
  const [list, setList] = useState<IngestionQueryState<IngestionRunListResponse>>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const defaultRunId = useRef<string | null>(null);
  const retryUntil = useRef(0);
  const shouldPoll = useRef(false);
  const correctedPage = useRef(false);
  const previousSelection = useRef(selection);
  const previousQuery = useRef(query);
  const selectedId = selection === null ? defaultId : selection.id;

  useEffect(() => {
    if (!ready) return;
    let active = true;
    let running = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    let unauthorized = false;
    let observedActive = false;
    let pendingRequest = false;
    // 선택이나 페이지 변경 뒤 도착한 응답은 정리된 이전 주기에서 무시
    if (selection !== previousSelection.current) setDetail({ status: 'loading' });
    if (query !== previousQuery.current) setList({ status: 'loading' });
    previousSelection.current = selection;
    previousQuery.current = query;

    /** 429의 초 단위와 HTTP 날짜를 재조회 가능 시각으로 변환 */
    function waitAfter(response: Response): void {
      const header = response.headers.get('Retry-After');
      const seconds = header === null ? NaN : Number(header);
      const until = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000
        : Math.max(Date.now(), Date.parse(header ?? '') || Date.now() + 60000);
      retryUntil.current = Math.max(retryUntil.current, until);
      setRetryAt(retryUntil.current);
    }

    /** 서버 인증과 제한을 유지하며 조회하고 안전한 고정 오류만 화면으로 전달 */
    async function read(path: string): Promise<Response> {
      if (Date.now() < retryUntil.current) throw new Error('재조회 대기 중');
      const response = await fetch(`/api/v1/admin/ingestion/${path}`, {
        credentials: 'same-origin', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (!active) throw new Error('취소된 조회');
      if (response.status === 401) { unauthorized = true; requireLogin(); throw new Error('인증 만료'); }
      if (response.status === 429) waitAfter(response);
      return response;
    }

    /** 기존 선택을 유지하며 상세 조회, 잘못된 주소와 실제 404는 해당 영역에서 안내 */
    async function loadDetail(id: string | null): Promise<boolean> {
      if (id === null) { if (active) setDetail({ status: 'success', data: null }); return true; }
      if (!ingestionRunIdSchema.safeParse(id).success) {
        if (active) setDetail({ status: 'error', message: '실행 ID 형식이 올바르지 않습니다. 목록에서 실행을 선택해 주세요.' });
        return true;
      }
      let message = '실행 상세를 불러오지 못했습니다. 다시 조회해 주세요.';
      try {
        const response = await read(`runs/${id}`);
        if (response.status === 404) {
          if (active) setDetail({ status: 'error', message: '실행 기록을 찾을 수 없습니다.' });
          return true;
        }
        if (response.status === 429) message = '요청이 많습니다. 잠시 후 다시 조회해 주세요.';
        if (!response.ok) throw new Error('상세 조회 실패');
        const result = ingestionRunResponseSchema.parse(await response.json());
        if (result.run.id !== id) throw new Error('상세 ID 불일치');
        if (result.run.status === 'ACCEPTED' || result.run.status === 'RUNNING') observedActive = true;
        if (active) setDetail({ status: 'success', data: result.run });
        return true;
      } catch {
        if (active) setDetail((previous) => ({ status: 'error', message: Date.now() < retryUntil.current
          ? '요청이 많습니다. 잠시 후 다시 조회해 주세요.' : message, data: previous.data }));
        return false;
      }
    }

    /** 초과 페이지는 같은 주기 안에서 마지막 유효 페이지로 한 번 복구 */
    async function loadList(): Promise<boolean> {
      let message = '실행 기록 목록을 불러오지 못했습니다. 다시 조회해 주세요.';
      try {
        const response = await read(`runs?${new URLSearchParams({ page: String(query.page), limit: String(query.limit) })}`);
        if (response.status === 429) message = '요청이 많습니다. 잠시 후 다시 조회해 주세요.';
        if (!response.ok) throw new Error('목록 조회 실패');
        const result = ingestionRunListResponseSchema.parse(await response.json());
        if (!active) return false;
        if (result.items.some((run) => run.status === 'ACCEPTED' || run.status === 'RUNNING')) observedActive = true;
        const { pagination } = result;
        if (pagination.page !== query.page || pagination.limit !== query.limit
          || pagination.totalPages !== Math.ceil(pagination.total / query.limit) || result.items.length > query.limit) throw new Error('목록 응답 오류');
        if (pagination.total > 0 && query.page > pagination.totalPages && !correctedPage.current) {
          correctedPage.current = true;
          setQuery((previous) => ({ ...previous, page: pagination.totalPages }));
        } else setList({ status: 'success', data: result });
        return true;
      } catch {
        if (active) setList((previous) => ({ status: 'error', message, data: previous.data }));
        return false;
      }
    }

    /** 현재 상태는 선택한 과거 기록과 별도로 확인하고 기본 상세만 최초 결정 */
    async function loadStatus(): Promise<boolean> {
      let message = '현재 수집 상태를 불러오지 못했습니다. 수집 여부를 확인할 수 없습니다.';
      try {
        const response = await read(requestId ? `status?${new URLSearchParams({ requestId })}` : 'status');
        if (response.status === 429) message = '요청이 많습니다. 잠시 후 다시 조회해 주세요.';
        if (!response.ok) throw new Error('상태 조회 실패');
        const result = ingestionStatusResponseSchema.parse(await response.json());
        if (!active) return false;
        if (result.requestedRun && result.requestedRun.requestId !== requestId) throw new Error('요청 ID 불일치');
        pendingRequest = observeStatus(result);
        setStatus({ status: 'success', data: result });
        shouldPoll.current = result.isRunning !== false || result.currentRun !== null;
        if (defaultRunId.current === null) {
          defaultRunId.current = (result.currentRun ?? result.lastRun)?.id ?? null;
          setDefaultId(defaultRunId.current);
        }
        return true;
      } catch {
        if (active) {
          pendingRequest = observeStatus(null);
          setStatus((previous) => ({ status: 'error', message, data: previous.data }));
        }
        return false;
      }
    }

    /** 숨김 중 반복을 멈추고, 완료 반영 또는 오류 확인까지 직전 주기가 끝난 뒤 5초 대기 */
    function schedule(retry: boolean): void {
      clearTimeout(timer);
      if (!active || unauthorized || document.visibilityState !== 'visible') return;
      if (shouldPoll.current || observedActive || pendingRequest || retry || retryUntil.current > Date.now()) {
        timer = setTimeout(() => { correctedPage.current = false; void refresh(); }, Math.max(5000, retryUntil.current - Date.now()));
      }
    }

    /** 복귀와 수동 조회가 겹치면 진행 중 주기를 마친 뒤 한 번만 추가 조회 */
    async function refresh(): Promise<void> {
      if (!active || unauthorized || document.visibilityState !== 'visible') return;
      if (Date.now() < retryUntil.current) { schedule(true); return; }
      if (running) { pending = true; return; }
      clearTimeout(timer);
      running = true;
      observedActive = false;
      controller = new AbortController();
      setBusy(true);
      setRetryAt(0);
      const id = selection === null ? defaultRunId.current : selection.id;
      const results = await Promise.all([loadStatus(), loadList(), ...(id !== null ? [loadDetail(id)] : [])]);
      if (active && id === null) results.push(await loadDetail(selection === null ? defaultRunId.current : null));
      running = false;
      if (!active) return;
      setBusy(false);
      if (pending) { pending = false; void refresh(); }
      else schedule(requestId ? results.slice(1).includes(false) : results.includes(false));
    }

    /** 탭 복귀의 focus와 visibilitychange를 묶어 한 번만 현재 페이지 재조회 */
    function resume(): void {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = setTimeout(() => { correctedPage.current = false; void refresh(); }, 100);
    }
    function restore(event: PageTransitionEvent): void { if (event.persisted) resume(); }
    void refresh();
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false; clearTimeout(timer); controller?.abort();
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [selection, query, attempt, requireLogin, ready, requestId, observeStatus]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);

  return { status, detail, list, query, selectedId, busy, retryAt,
    setQuery: (next: { page: number; limit: number }) => { correctedPage.current = false; setQuery(next); },
    refresh: () => { if (Date.now() >= retryUntil.current && !busy) { correctedPage.current = false; setAttempt((value) => value + 1); } } };
}
