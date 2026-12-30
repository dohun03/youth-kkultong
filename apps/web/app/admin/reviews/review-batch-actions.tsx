'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { KeyboardEvent } from 'react';
import { batchRejectSchema, batchReviewSchema } from '@youth-kkultong/shared';
import type { BatchReviewItem, BatchReviewResponse, BatchReviewResult, ReviewListItem } from '@youth-kkultong/shared';
import { useAdminSession } from '../admin-session';
import { BatchStatusControls, BatchStatusObservation, useBatchReviewStatus } from './review-batch-status';

/** 모달을 열 때 고정하는 처리 대상과 목록 갱신 뒤에도 표시할 제목 */
type Target = BatchReviewItem & { title: string };
/** 확인한 작업과 처리 대상을 현재 페이지의 선택 변경과 분리해 보관 */
type Confirmation = { action: 'approve' | 'reject'; targets: Target[] };
/** 마지막 실행의 대상, 작업과 후보별 결과를 화면 메모리에 보관 */
type BatchResult = Confirmation & { response: BatchReviewResponse };

const outcomeLabels = { SUCCESS: '성공', CONFLICT: '충돌', FAILED: '실패', UNKNOWN: '확인 필요' };

/** 승인, 거절과 결과 조회 버튼을 텍스트와 함께 구분하는 선 아이콘 */
function ReviewActionIcon({ name }: { name: 'approve' | 'reject' | 'results' }) {
  return <svg className="admin-button-icon" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {name === 'approve' ? <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>
      : name === 'reject' ? <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></>
        : <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></>}
  </svg>;
}

/** 결과 유형별 색상과 명시적인 이름, 굵은 건수로 페이지와 모달의 집계를 표시 */
function BatchSummary({ summary }: { summary: BatchReviewResponse['summary'] }) {
  return <>
    <span className="admin-batch-total">전체 <strong>{summary.total}건</strong></span>
    {([{ key: 'success', label: '성공' }, { key: 'conflict', label: '충돌' },
      { key: 'failed', label: '실패' }, { key: 'unknown', label: '확인 필요' }] as const).map(({ key, label }) =>
      <span key={key} className={`admin-batch-count is-${key}`}>{label} <strong>{summary[key]}건</strong></span>)}
  </>;
}

/** 서버 원문을 출력하지 않고 후보별 결과 코드에 맞는 안전한 안내를 제공 */
function resultMessage(item: BatchReviewResult, action: Confirmation['action']): string {
  if (item.outcome === 'SUCCESS') return action === 'approve' ? '승인한 내용이 공개에 반영되었습니다.' : '공통 사유로 거절했습니다. 현재 공개본을 유지합니다.';
  if (item.outcome === 'UNKNOWN') return '원래 요청의 반영 여부를 확인하지 못했습니다. 아래 현재 DB 상태를 확인해 주세요.';
  if (item.outcome === 'CONFLICT') {
    if (item.code === 'REVIEW_NOT_PENDING') return '이미 처리되었거나 대체된 검수 후보입니다. 최신 상세를 확인해 주세요.';
    if (item.code === 'REVIEW_CONTENT_CONFLICT') return '검수 대상의 내용이 변경되었습니다. 최신 상세를 확인해 주세요.';
    if (item.code === 'REVIEW_BASE_CONFLICT') return '검수 기준이 되는 공개 정책이 변경되었습니다. 최신 상세를 확인해 주세요.';
    return '후보의 내용 또는 처리 상태가 변경되었습니다. 최신 상세를 확인해 주세요.';
  }
  if (item.code === 'REVIEW_NOT_FOUND') return '검수 후보를 찾을 수 없습니다.';
  if (item.code === 'BAD_REQUEST') return '후보의 입력 정보를 확인해 주세요.';
  return '처리가 반영되지 않았습니다. 최신 상태를 확인한 뒤 다시 선택해 주세요.';
}

/** 요청 순서, 성공 상태와 집계까지 확인해 손상된 응답을 확정 결과로 표시하지 않도록 검사 */
function isBatchResponse(value: unknown, confirmation: Confirmation): value is BatchReviewResponse {
  if (typeof value !== 'object' || value === null) return false;
  const data = value as Partial<BatchReviewResponse>;
  if (!Array.isArray(data.items) || data.items.length !== confirmation.targets.length || !data.summary) return false;
  const counts = { total: data.items.length, success: 0, conflict: 0, failed: 0, unknown: 0 };
  for (const [index, item] of data.items.entries()) {
    if (!item || item.id !== confirmation.targets[index].id) return false;
    if (item.outcome === 'SUCCESS') {
      const result = item.result;
      if (!result || result.id !== item.id || result.status !== (confirmation.action === 'approve' ? 'APPROVED' : 'REJECTED')
        || (result.policyId !== null && typeof result.policyId !== 'string')
        || typeof result.closedAt !== 'string' || !Number.isFinite(Date.parse(result.closedAt))) return false;
      counts.success++;
    } else {
      if (!['CONFLICT', 'FAILED', 'UNKNOWN'].includes(item.outcome)
        || typeof item.code !== 'string' || typeof item.message !== 'string') return false;
      if (item.outcome === 'CONFLICT') counts.conflict++;
      else if (item.outcome === 'FAILED') counts.failed++;
      else counts.unknown++;
    }
  }
  return (Object.keys(counts) as (keyof typeof counts)[]).every((key) => data.summary?.[key] === counts[key]);
}

/** 확인과 결과 모달의 처음과 마지막 조작 요소 사이에서 키보드 초점을 순환 */
function trapDialogFocus(event: KeyboardEvent<HTMLDialogElement>): void {
  if (event.key !== 'Tab') return;
  const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), a[href]');
  const first = controls[0], last = controls[controls.length - 1];
  if (!first) { event.preventDefault(); return; }
  if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
    event.preventDefault(); last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault(); first.focus();
  }
}

/** 현재 페이지의 선택을 확인 모달에서 제출하고 마지막 후보별 결과를 목록과 독립적으로 표시 */
export function ReviewBatchActions({ selectedItems, onComplete }: {
  selectedItems: ReviewListItem[];
  onComplete: () => void;
}) {
  const { requireLogin } = useAdminSession();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BatchResult | null>(null);
  const status = useBatchReviewStatus(result?.response ?? null);
  const [showResult, setShowResult] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const resultDialogRef = useRef<HTMLDialogElement>(null);
  const resultCloseRef = useRef<HTMLButtonElement>(null);
  const resultButtonRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const pending = useRef(false);
  const active = useRef(true);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; controller.current?.abort(); };
  }, []);

  useEffect(() => {
    if (!confirmation) return;
    // showModal이 배경 접근과 초점 이탈을 막고 브라우저의 기본 Tab 순환을 제공
    dialogRef.current?.showModal();
    (confirmation.action === 'reject' ? reasonRef.current : confirmRef.current)?.focus();
  }, [confirmation]);

  useEffect(() => { if (result) resultRef.current?.focus(); }, [result]);

  useEffect(() => {
    if (!showResult) return;
    resultDialogRef.current?.showModal();
    resultCloseRef.current?.focus();
  }, [showResult]);

  /** 결과를 닫아도 마지막 처리 내역을 보관하고 결과 보기 버튼으로 초점을 반환 */
  function closeResult(): void {
    resultDialogRef.current?.close();
    setShowResult(false);
    resultButtonRef.current?.focus();
  }

  useEffect(() => {
    if (!retryAt) return;
    const timeout = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [retryAt]);

  /** 현재 응답의 제목과 두 해시를 복사해 확인부터 요청 완료까지 같은 대상을 유지 */
  function open(action: Confirmation['action'], trigger: HTMLButtonElement): void {
    if (pending.current || selectedItems.length === 0) return;
    triggerRef.current = trigger;
    setReason('');
    setError('');
    setConfirmation({ action, targets: selectedItems.map(({ id, title, contentHash, baseContentHash }) => ({ id, title, contentHash, baseContentHash })) });
  }

  /** 취소와 Escape는 실행 없이 모달을 닫고 열었던 버튼으로 초점을 반환 */
  function cancel(): void {
    if (pending.current) return;
    dialogRef.current?.close();
    setConfirmation(null);
    setReason('');
    setError('');
    triggerRef.current?.focus();
  }

  /** 확인한 대상을 한 번 전송하고 30초 뒤에도 응답이 없으면 확인 필요 결과로 보존 */
  async function submit(form: HTMLFormElement): Promise<void> {
    if (!confirmation || pending.current || Date.now() < retryAt) return;
    const items = confirmation.targets.map(({ id, contentHash, baseContentHash }) => ({ id, contentHash, baseContentHash }));
    const confirmYouthRelevance = new FormData(form).has('confirmYouthRelevance');
    const parsed = confirmation.action === 'reject' ? batchRejectSchema.safeParse({ items, reason }) : batchReviewSchema.safeParse({ items, confirmYouthRelevance });
    if (!parsed.success) {
      setError(confirmation.action === 'reject' && !batchRejectSchema.shape.reason.safeParse(reason).success
        ? '거절 사유를 앞뒤 공백 제외 1~1000자로 입력해 주세요.' : '선택한 후보 정보를 확인하지 못했습니다. 취소 후 목록을 새로고침해 주세요.');
      (confirmation.action === 'reject' ? reasonRef.current : confirmRef.current)?.focus();
      return;
    }
    // React의 다음 렌더 전에 연속 클릭과 Enter가 들어와도 POST는 한 번만 시작
    pending.current = true;
    setSubmitting(true);
    setError('');
    dialogRef.current?.focus();
    const requestController = new AbortController();
    controller.current = requestController;
    const timeout = setTimeout(() => requestController.abort(), 30000);
    let response: BatchReviewResponse | null = null;
    try {
      const http = await fetch(`/api/v1/admin/reviews/batch-${confirmation.action}`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed.data), signal: requestController.signal,
      });
      if (!active.current) return;
      if (http.status === 401) { requireLogin(); return; }
      if (http.status >= 400 && http.status < 500) {
        // 전체 요청 거부는 후보별 처리 결과와 구분하고 명시적인 재확인만 허용
        if (http.status === 429) {
          const header = http.headers.get('Retry-After');
          const seconds = header === null ? NaN : Number(header);
          setRetryAt(Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000
            : Math.max(Date.now(), Date.parse(header ?? '') || Date.now() + 60000));
        }
        setError(http.status === 429 ? '요청이 많습니다. 안내된 대기 후 다시 확정해 주세요.'
          : http.status === 403 ? '요청 출처를 확인하지 못했습니다. 접속 주소를 확인해 주세요.'
            : '요청이 거부되었습니다. 취소 후 목록과 입력값을 확인해 주세요.');
        return;
      }
      if (!http.ok) throw new Error('일괄 처리 응답 유실');
      const value: unknown = await http.json();
      if (!isBatchResponse(value, confirmation)) throw new Error('일괄 처리 응답 오류');
      response = value;
    } catch {
      // 연결 종료는 저장 취소의 증거가 아니므로 실패 대신 확인 필요로 보존
      response = { items: confirmation.targets.map(({ id }) => ({ id, outcome: 'UNKNOWN', code: 'REVIEW_OUTCOME_UNKNOWN', message: '' })),
        summary: { total: items.length, success: 0, conflict: 0, failed: 0, unknown: items.length } };
    } finally {
      clearTimeout(timeout);
      if (active.current) { pending.current = false; setSubmitting(false); }
    }
    // 이동 또는 인증 종료 뒤 도착한 결과는 보호 화면 메모리를 되살리지 않음
    if (!active.current || !response) return;
    dialogRef.current?.close();
    setConfirmation(null);
    setReason('');
    setResult({ ...confirmation, response });
    onComplete();
  }

  return <>
    <div className="admin-batch-buttons" aria-label="선택한 후보 일괄 검수">
      <button type="button" className="admin-search-button" disabled={!selectedItems.length || submitting}
        onClick={(event) => open('approve', event.currentTarget)}><ReviewActionIcon name="approve" />선택 승인</button>
      <button type="button" className="admin-secondary admin-batch-reject" disabled={!selectedItems.length || submitting}
        onClick={(event) => open('reject', event.currentTarget)}><ReviewActionIcon name="reject" />선택 거절</button>
    </div>
    {confirmation && <dialog ref={dialogRef} className="admin-batch-dialog" tabIndex={-1}
      aria-labelledby="batch-confirm-title" aria-describedby="batch-confirm-impact" aria-busy={submitting}
      onKeyDown={trapDialogFocus}
      onCancel={(event) => { event.preventDefault(); cancel(); }}>
      <h3 id="batch-confirm-title">선택 {confirmation.targets.length.toLocaleString('ko-KR')}건 {confirmation.action === 'approve' ? '승인' : '거절'} 확인</h3>
      <p id="batch-confirm-impact">{confirmation.action === 'approve' ? '선택한 후보를 승인하면 검수한 내용이 공개에 반영됩니다.' : '선택한 후보 모두에 같은 거절 사유가 저장되며 현재 공개본을 유지합니다.'}</p>
      {confirmation.action === 'reject' && <p className="review-warning">거절한 내용과 같은 해시가 다시 수집돼도 자동으로 검수 대기에 등록되지 않습니다. 다른 내용으로 변경되면 새 검수 대상이 될 수 있습니다.</p>}
      <form onSubmit={(event) => { event.preventDefault(); void submit(event.currentTarget); }}>
        <fieldset disabled={submitting}>
          <legend className="admin-table-caption">일괄 검수 확인</legend>
          {confirmation.action === 'approve' && <label><input type="checkbox" name="confirmYouthRelevance" required />
            선택한 모든 정책에서 청년이 신청하거나 직접 혜택을 받을 수 있음을 확인했습니다.</label>}
          {confirmation.action === 'reject' && <>
            <label htmlFor="batch-reason">공통 거절 사유 (필수, 1~1000자)</label>
            <textarea ref={reasonRef} id="batch-reason" rows={5} value={reason} aria-invalid={Boolean(error)}
              aria-describedby={`batch-reason-count${error ? ' batch-confirm-error' : ''}`}
              onChange={(event) => { setReason(event.target.value); setError(''); }} />
            <p id="batch-reason-count">앞뒤 공백 제외 {reason.trim().length.toLocaleString('ko-KR')} / 1,000자</p>
          </>}
          {error && <p id="batch-confirm-error" className="admin-error" role="alert">{error}</p>}
          <div className="admin-batch-buttons"><button ref={confirmRef} type="submit" className={`admin-search-button${confirmation.action === 'reject' ? ' admin-batch-reject' : ''}`} disabled={retryAt > 0}>
            <ReviewActionIcon name={confirmation.action} />{confirmation.action === 'approve' ? '승인 확정' : '거절 확정'}</button>
            <button type="button" className="admin-secondary" onClick={cancel}>취소</button></div>
        </fieldset>
      </form>
      {submitting && <p role="status">선택 {confirmation.targets.length.toLocaleString('ko-KR')}건을 처리하고 있습니다. 결과를 기다려 주세요.</p>}
    </dialog>}
    {result && <>
      <section className="admin-batch-result" aria-labelledby="batch-result-title">
        <h3 id="batch-result-title" className="admin-table-caption">일괄 {result.action === 'approve' ? '승인' : '거절'} 결과</h3>
        <p ref={resultRef} tabIndex={-1} role="status" className="admin-batch-summary">
          <span className="admin-batch-action-label">{result.action === 'approve' ? '승인 결과' : '거절 결과'}</span>
          <BatchSummary summary={result.response.summary} /></p>
        <button ref={resultButtonRef} type="button" className="admin-search-button admin-batch-view" disabled={submitting}
          aria-haspopup="dialog" onClick={() => setShowResult(true)}><ReviewActionIcon name="results" />결과 보기</button>
        {result.response.summary.unknown > 0 && <BatchStatusControls status={status} />}
      </section>
      {showResult && <dialog ref={resultDialogRef} className="admin-batch-dialog admin-batch-result-dialog"
        aria-labelledby="batch-result-dialog-title" onKeyDown={trapDialogFocus}
        onCancel={(event) => { event.preventDefault(); closeResult(); }}>
        <div className="admin-batch-result-heading"><h3 id="batch-result-dialog-title">일괄 {result.action === 'approve' ? '승인' : '거절'} 처리 내역</h3>
          <button ref={resultCloseRef} type="button" className="admin-secondary" onClick={closeResult}>닫기</button></div>
        <p className="admin-batch-summary"><BatchSummary summary={result.response.summary} /></p>
        {result.response.summary.unknown > 0 && <>
          <p className="review-warning">확인 필요는 원래 요청의 결과입니다. 현재 DB 상태는 다른 요청이 처리한 결과일 수도 있어 원래 요청의 성공으로 바꾸지 않습니다.</p>
          <BatchStatusControls status={status} />
        </>}
        <p className="admin-description">목록을 갱신해도 마지막 처리 결과는 유지됩니다. 화면 이동이나 새로고침 후에는 <Link href="/admin/history" prefetch={false}>처리 이력</Link>에서 확인할 수 있습니다.</p>
        <ul className="admin-batch-result-list">{result.response.items.map((item, index) => <li key={item.id}>
          <div><strong>{result.targets[index].title}</strong><span className={`admin-badge is-${item.outcome.toLowerCase()}`}>{outcomeLabels[item.outcome]}</span></div>
          <p>{resultMessage(item, result.action)}</p>
          {item.outcome === 'UNKNOWN' && <BatchStatusObservation observation={status.observations[item.id]} failed={Boolean(status.error)} />}
          <Link href={`/admin/reviews/${encodeURIComponent(item.id)}`} prefetch={false} target="_blank" rel="noopener noreferrer" aria-label={`${result.targets[index].title} 상세 (새 탭)`}>상세 보기</Link>
        </li>)}</ul>
      </dialog>}
    </>}
  </>;
}
