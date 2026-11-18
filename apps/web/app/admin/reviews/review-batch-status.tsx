'use client';

import { useEffect, useRef, useState } from 'react';
import type { BatchReviewResponse, BatchReviewStatusResponse } from '@youth-kkultong/shared';
import { useAdminSession } from '../admin-session';

/** 원래 요청 결과와 별도로 보관하는 후보의 현재 DB 상태와 조회 시각 */
type Observation = { checkedAt: string; item: BatchReviewStatusResponse['items'][number] };
/** 조회 실패 시에도 마지막 관측값을 유지하는 재확인 화면 상태 */
interface StatusState {
  observations: Record<string, Observation>;
  checking: boolean;
  attempts: number;
  remaining: number;
  stopped: boolean;
  retryAt: number;
  error: string;
}
const initialState: StatusState = { observations: {}, checking: false, attempts: 0, remaining: 0, stopped: false, retryAt: 0, error: '' };
const supersededLabels = { SOURCE_CHANGED: '원본 변경', PUBLIC_BASE_CHANGED: '공개 기준 변경',
  MATCHES_PUBLIC: '공개본과 일치', PREVIOUSLY_REJECTED: '이미 거절한 내용' };

/** 응답의 순서, 필수 필드와 시각을 검사해 손상된 조회를 완료로 표시하지 않도록 확인 */
function isStatusResponse(value: unknown, ids: string[]): value is BatchReviewStatusResponse {
  if (typeof value !== 'object' || value === null) return false;
  const data = value as Partial<BatchReviewStatusResponse>;
  if (typeof data.checkedAt !== 'string' || !Number.isFinite(Date.parse(data.checkedAt))
    || !Array.isArray(data.items) || data.items.length !== ids.length) return false;
  return data.items.every((item, index) => {
    if (!item || item.id !== ids[index]) return false;
    if (item.found === false) return true;
    return item.found === true && ['PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED'].includes(item.status)
      && typeof item.contentHash === 'string' && /^[0-9a-f]{64}$/.test(item.contentHash)
      && (item.baseContentHash === null || (typeof item.baseContentHash === 'string' && /^[0-9a-f]{64}$/.test(item.baseContentHash)))
      && (item.reviewedBy === null || typeof item.reviewedBy === 'string')
      && (item.closedAt === null || (typeof item.closedAt === 'string' && Number.isFinite(Date.parse(item.closedAt))))
      && (item.rejectionReason === null || typeof item.rejectionReason === 'string')
      && (item.supersededReason === null || (typeof item.supersededReason === 'string' && Object.hasOwn(supersededLabels, item.supersededReason)));
  });
}

/** 확인 필요 후보만 최대 20회 자동 조회하고 수동 조회에서도 처리 POST를 반복하지 않도록 관리 */
export function useBatchReviewStatus(response: BatchReviewResponse | null) {
  const { requireLogin } = useAdminSession();
  const [state, setState] = useState<StatusState>(initialState);
  const checkRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const ids = response?.items.filter((item) => item.outcome === 'UNKNOWN').map((item) => item.id) ?? [];
    if (!ids.length) { setState(initialState); checkRef.current = null; return; }
    // 한 실행의 관측값과 타이머를 묶어 새 결과 또는 화면 이동 뒤 늦은 응답을 차단
    let active = true;
    let current: StatusState = { ...initialState, remaining: ids.length };
    let timer: ReturnType<typeof setTimeout>;
    let request: AbortController | null = null;
    setState(current);

    /** 아직 종료 상태를 확인하지 못한 후보만 자동 조회 대상으로 반환 */
    function unresolved(): string[] {
      return ids.filter((id) => {
        const item = current.observations[id]?.item;
        return !item || !item.found || item.status === 'PENDING';
      });
    }

    /** 현재 조회 상태를 화면에 반영 */
    function publish(change: Partial<StatusState>): void {
      current = { ...current, ...change };
      if (active) setState(current);
    }

    /** 이전 읽기가 끝난 뒤 3초 이상 기다리고 Retry-After와 자동 조회 상한을 함께 준수 */
    function schedule(): void {
      if (!active) return;
      const remaining = unresolved().length;
      publish({ remaining });
      if (remaining && !current.stopped && current.attempts < 20) {
        timer = setTimeout(() => void check(true), Math.max(3000, current.retryAt - Date.now()));
      } else if (current.retryAt > Date.now()) {
        timer = setTimeout(() => publish({ retryAt: 0 }), current.retryAt - Date.now());
      }
    }

    /** 상태 조회 한 번을 수행하고 실패하면 기존 관측값을 남긴 채 다음 읽기를 준비 */
    async function check(automatic: boolean): Promise<void> {
      if (!active || current.checking || Date.now() < current.retryAt) return;
      const queryIds = automatic ? unresolved() : ids;
      if (!queryIds.length) return;
      clearTimeout(timer);
      publish({ checking: true, error: '', retryAt: 0, attempts: current.attempts + (automatic ? 1 : 0) });
      request = new AbortController();
      const timeout = setTimeout(() => request?.abort(), 30000);
      try {
        const http = await fetch('/api/v1/admin/reviews/batch-status', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: queryIds }), signal: request.signal,
        });
        if (!active) return;
        if (http.status === 401) {
          active = false;
          checkRef.current = null;
          requireLogin();
          return;
        }
        if (http.status === 429) {
          const header = http.headers.get('Retry-After');
          const seconds = header === null ? NaN : Number(header);
          const retryAt = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000
            : Math.max(Date.now(), Date.parse(header ?? '') || Date.now() + 60000);
          publish({ retryAt, error: '상태 조회 요청이 많습니다. 안내된 대기 후 다시 조회합니다. 마지막 확인값을 유지합니다.' });
          return;
        }
        if (!http.ok) {
          // 권한과 입력 오류는 같은 읽기를 자동 반복해도 해결되지 않으므로 수동 확인으로 전환
          if (http.status >= 400 && http.status < 500) publish({ stopped: true });
          throw new Error(http.status === 403 ? 'ORIGIN' : 'STATUS');
        }
        const value: unknown = await http.json();
        if (!active) return;
        if (!isStatusResponse(value, queryIds)) throw new Error('INVALID_RESPONSE');
        const observations = { ...current.observations };
        for (const item of value.items) observations[item.id] = { checkedAt: value.checkedAt, item };
        publish({ observations });
      } catch (error) {
        if (!active) return;
        // 응답 구조가 계약과 다르면 마지막 관측값을 보관하고 사람이 다시 확인하도록 안내
        if (error instanceof SyntaxError || (error instanceof Error && error.message === 'INVALID_RESPONSE')) publish({ stopped: true });
        publish({ error: error instanceof Error && error.message === 'ORIGIN'
          ? '요청 출처를 확인하지 못했습니다. 접속 주소를 확인한 뒤 상태를 다시 조회해 주세요.'
          : '상태 조회에 실패했습니다. 마지막 확인값을 유지합니다. 잠시 후 다시 조회해 주세요.' });
      } finally {
        clearTimeout(timeout);
        if (active) { publish({ checking: false }); schedule(); }
      }
    }

    checkRef.current = () => { void check(false); };
    schedule();
    return () => { active = false; clearTimeout(timer); request?.abort(); checkRef.current = null; };
  }, [response, requireLogin]);

  return { ...state, refresh: () => checkRef.current?.() };
}

/** 원래 요청 집계와 분리해 자동 조회 진행, 읽기 실패와 수동 재확인을 안내 */
export function BatchStatusControls({ status }: { status: ReturnType<typeof useBatchReviewStatus> }) {
  return <div className="admin-batch-status-controls">
    <p role="status">{status.checking ? '현재 DB 상태를 조회하고 있습니다.'
      : status.remaining > 0 ? status.stopped ? '자동 조회를 중단했습니다. 안내를 확인한 뒤 상태를 다시 조회해 주세요.'
        : status.attempts >= 20 ? '자동 조회 20회를 마쳤습니다. 미확정 항목은 상태를 다시 조회해 주세요.'
        : `미확정 ${status.remaining}건을 3초 간격으로 확인합니다. 자동 조회 ${status.attempts}/20회.`
        : '확인 필요 항목의 현재 종료 상태를 확인했습니다.'}</p>
    {status.error && <p role="alert" className="admin-error">{status.error}</p>}
    <button type="button" className="admin-secondary" disabled={status.checking || status.retryAt > Date.now()}
      onClick={status.refresh}>상태 다시 조회</button>
  </div>;
}

/** 원래 요청 성공으로 바꾸지 않고 관측한 상태와 기존 처리 정보를 안전한 텍스트로 표시 */
export function BatchStatusObservation({ observation, failed }: { observation?: Observation; failed: boolean }) {
  const item = observation?.item;
  const label = !item ? failed ? '조회 불가' : '조회 전'
    : !item.found ? '조회 불가' : { PENDING: '아직 대기', APPROVED: '승인 상태 확인', REJECTED: '거절 상태 확인', SUPERSEDED: '대체됨' }[item.status];
  return <section className="admin-batch-observation" aria-label="현재 DB 상태">
    <p><b>현재 DB 상태: {label}</b></p>
    {observation && <p>확인 시각: <time dateTime={observation.checkedAt}>{new Date(observation.checkedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}</time></p>}
    {item && !item.found && <p>해당 후보를 찾을 수 없어 반영 여부를 확인할 수 없습니다.</p>}
    {item?.found && <>
      {item.status === 'PENDING' && <p>원래 요청이 계속 처리 중일 수 있어 결과가 미확정입니다.</p>}
      {item.reviewedBy !== null && <p>처리자: {item.reviewedBy}</p>}
      {item.closedAt !== null && <p>종료 시각: <time dateTime={item.closedAt}>{new Date(item.closedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}</time></p>}
      {item.rejectionReason !== null && <p className="admin-batch-rejection-reason">거절 사유: {item.rejectionReason}</p>}
      {item.supersededReason !== null && <p>대체 사유: {supersededLabels[item.supersededReason]}</p>}
    </>}
  </section>;
}
