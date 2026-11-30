'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ingestionRunRequestSchema, ingestionRunResponseSchema } from '@youth-kkultong/shared';
import type { IngestionRunView, IngestionStatusResponse } from '@youth-kkultong/shared';
import { useAdminSession } from '../admin-session';

const storageKey = 'youth-kkultong:admin:ingestion-request:v1';

/** 미확정 요청을 탭에 보관하고 명시적 접수와 서버 확인을 분리 */
export function useIngestionRequest() {
  const { requireLogin } = useAdminSession();
  const [stored, setStored] = useState<{ ready: boolean; requestId: string | null }>({ ready: false, requestId: null });
  const [storageError, setStorageError] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [requestedRun, setRequestedRun] = useState<IngestionRunView | null>(null);
  const requestId = useRef<string | null>(null);
  const attempts = useRef(0);
  const posting = useRef(false);
  const mounted = useRef(false);

  /** 저장된 형식을 검증하고 손상 또는 접근 오류는 접수 차단 사유로 표시 */
  const restore = useCallback(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      let id: string | null = null;
      if (raw !== null) {
        const value = JSON.parse(raw);
        if (!value || value.version !== 1 || Object.keys(value).length !== 2) throw new Error('저장 형식 오류');
        id = ingestionRunRequestSchema.parse({ requestId: value.requestId }).requestId.toLowerCase();
      }
      if (requestId.current !== id) setRequestedRun(null);
      requestId.current = id;
      attempts.current = 0;
      setStored({ ready: true, requestId: id });
      setStorageError('');
      setMessage(id ? '원래 요청의 접수 여부를 확인하고 있습니다.' : '');
    } catch {
      setStored({ ready: true, requestId: requestId.current });
      setStorageError('접수 요청 저장소에 접근할 수 없거나 저장 형식이 올바르지 않습니다. 저장소를 확인한 뒤 다시 시도해 주세요.');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    restore();
    return () => { mounted.current = false; };
  }, [restore]);

  /** 같은 요청의 종료와 반영 확정만 보관 해제하고 미접수 확인은 최대 12회로 제한 */
  const observeStatus = useCallback((status: IngestionStatusResponse | null): boolean => {
    const id = requestId.current;
    if (!id || posting.current) return false;
    const run = status?.requestedRun;
    if (run?.requestId === id) {
      setRequestedRun(run);
      const active = run.status === 'ACCEPTED' || run.status === 'RUNNING';
      setMessage(active ? '원래 요청이 접수되어 실행 중입니다.' : run.commitOutcome === 'UNKNOWN'
        ? '원래 요청은 종료됐지만 DB 반영 여부를 확인 중입니다. 요청 ID를 보관합니다.' : '원래 요청의 종료 결과와 DB 반영 여부를 확인했습니다.');
      if (!active && run.commitOutcome !== 'UNKNOWN') {
        try {
          // 다른 화면이 바꾼 저장값을 덮어 지우지 않도록 같은 요청인지 먼저 확인
          const raw = sessionStorage.getItem(storageKey);
          if (raw !== null && String(JSON.parse(raw).requestId).toLowerCase() !== id) throw new Error('저장 요청 변경');
          sessionStorage.removeItem(storageKey);
          requestId.current = null;
          setStored({ ready: true, requestId: null });
          setStorageError('');
        } catch { setStorageError('종료 결과는 확인했지만 요청 ID를 저장소에서 정리하지 못했습니다. 저장소 확인을 다시 시도해 주세요.'); }
      }
      return active;
    }
    setRequestedRun(null);
    attempts.current++;
    setMessage(attempts.current >= 12 ? '원래 요청의 접수 여부가 아직 불명확합니다. 요청 ID를 보관합니다. 수동으로 다시 확인해 주세요.'
      : '원래 요청의 접수 여부를 확인하고 있습니다. 다른 실행은 원래 요청의 결과로 간주하지 않습니다.');
    return attempts.current < 12;
  }, []);

  /** 저장을 실제로 읽어 확인한 뒤 한 번만 POST하고 응답 유실은 상태 조회에 인계 */
  async function submit(): Promise<IngestionRunView | null> {
    if (posting.current || !stored.ready || storageError) return null;
    posting.current = true;
    setSubmitting(true);
    try {
      let id = requestId.current;
      try {
        id ??= crypto.randomUUID();
        const value = JSON.stringify({ version: 1, requestId: id });
        sessionStorage.setItem(storageKey, value);
        if (sessionStorage.getItem(storageKey) !== value) throw new Error('저장 확인 실패');
        requestId.current = id;
        attempts.current = 0;
        setStored({ ready: true, requestId: id });
      } catch {
        setStorageError('접수 요청 ID를 저장하지 못했습니다. 저장소를 확인한 뒤 다시 시도해 주세요.');
        return null;
      }
      setRequestedRun(null);
      setMessage('접수 중입니다.');
      const response = await fetch('/api/v1/admin/ingestion/runs', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: id }), signal: AbortSignal.timeout(15000) });
      if (!mounted.current) return null;
      if (response.status === 401) { requireLogin(); return null; }
      if (response.status === 409) {
        setMessage('다른 수집이 진행 중이거나 접수를 확인 중입니다. 원래 요청 ID로 다시 확인합니다.');
        return null;
      }
      if (response.status !== 200 && response.status !== 202) throw new Error('접수 응답 확인 필요');
      const { run } = ingestionRunResponseSchema.parse(await response.json());
      if (run.requestId !== id) throw new Error('요청 ID 불일치');
      setRequestedRun(run);
      setMessage('수집 요청이 접수되었습니다. 실행 결과를 확인합니다.');
      return run;
    } catch {
      if (mounted.current) setMessage('접수 응답을 확인하지 못했습니다. 원래 요청 ID로 접수 여부를 다시 확인합니다.');
      return null;
    } finally {
      posting.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }

  return { ...stored, storageError, message, submitting, requestedRun, restore, observeStatus, submit };
}
