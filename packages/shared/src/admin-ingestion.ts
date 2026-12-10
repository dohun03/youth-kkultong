import type { Pagination } from './admin.js';

/** 출처별로 기록하는 정책 수집 실행의 출처 */
export type IngestionSource = 'youthcenter' | 'gov24';

/** 수집 접수부터 종료까지의 실행 상태 */
export type IngestionRunStatus = 'ACCEPTED' | 'RUNNING' | 'SUCCESS' | 'FAILED' | 'INTERRUPTED';

/** 수집을 시작한 경로 */
export type IngestionRunTrigger = 'WEB' | 'CLI' | 'CRON';

/** 정책 저장의 실제 DB 반영 여부 */
export type IngestionCommitOutcome = 'NOT_COMMITTED' | 'COMMITTED' | 'UNKNOWN';

/** 수집 작업 또는 실행 기록에서 마지막으로 확인한 단계 */
export type IngestionRunStage = 'LOCK' | 'API' | 'PAGE_VALIDATION' | 'COLLECTION_VALIDATION'
  | 'TRANSFORMATION' | 'HASH' | 'DATABASE' | 'LOCK_RELEASE' | 'LOG' | 'COMPLETE' | 'RUN_STATE';

/** DB에서 확정된 정책 판정과 검수 건수 */
export interface IngestionRunResult {
  counts: { NEW: number; CHANGED: number; UNCHANGED: number; MISSING: number };
  reviewCreatedCount: number;
  reviewSupersededCount: number;
}

/** 정부24 API 요청 경로와 실패 기록에 쓰는 엔드포인트 이름 */
export const gov24Endpoints = ['serviceList', 'serviceDetail', 'supportConditions'] as const;
export type Gov24Endpoint = typeof gov24Endpoints[number];

/** 웹용 실패 정보 */
export interface SafeIngestionFailure {
  stage: IngestionRunStage;
  reason: string;
  endpoint?: Gov24Endpoint;
  pageNum?: number;
  attempts?: number;
  httpStatus?: number;
  code?: string;
}

/** 목록, 상세, 현재 상태에서 공통으로 사용하는 실행 요약 */
export interface IngestionRunView {
  id: string;
  source: IngestionSource;
  trigger: IngestionRunTrigger;
  requestId: string | null;
  requestedBy: string | null;
  status: IngestionRunStatus;
  stage: IngestionRunStage;
  commitOutcome: IngestionCommitOutcome;
  result: IngestionRunResult | null;
  failures: SafeIngestionFailure[];
  acceptedAt: string;
  startedAt: string | null;
  collectedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

/** 웹 수집 접수의 중복 방지 식별자 */
export interface IngestionRunRequest { source?: IngestionSource; requestId: string }

/** 접수와 상세 조회에서 공통으로 반환하는 실행 */
export interface IngestionRunResponse { run: IngestionRunView }

/** 목록의 선택적 페이지와 표시 개수 */
export interface IngestionRunListQuery { source?: IngestionSource; page?: number; limit?: number }

/** 실행 기록 목록과 기존 공통 페이지 정보 */
export interface IngestionRunListResponse {
  items: IngestionRunView[];
  pagination: Pagination;
}

/** 응답 유실 후 원래 웹 요청을 확인하기 위한 조건 */
export interface IngestionStatusQuery { source?: IngestionSource; requestId?: string }

/** 잠금 상태, 최신 실행과 원래 웹 요청의 확인 결과 */
export interface IngestionStatusResponse {
  source: IngestionSource;
  checkedAt: string;
  isRunning: boolean | null;
  activityWarning: 'STATE_UNVERIFIED' | 'LOCK_WITHOUT_RUN' | null;
  currentRun: IngestionRunView | null;
  lastRun: IngestionRunView | null;
  lastSuccessfulRun: IngestionRunView | null;
  requestedRun: IngestionRunView | null;
}
