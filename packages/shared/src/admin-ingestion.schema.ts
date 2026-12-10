import { z } from 'zod';
import { gov24Endpoints } from './admin-ingestion.js';
import type {
  IngestionRunListQuery, IngestionRunListResponse, IngestionRunRequest, IngestionRunResponse,
  IngestionRunView, IngestionStatusQuery, IngestionStatusResponse, SafeIngestionFailure,
} from './admin-ingestion.js';

const uuid = z.uuid();
const utcTime = z.iso.datetime({ offset: false });
const count = z.number().int().min(0).max(2_147_483_647);
const stage = z.enum([
  'LOCK', 'API', 'PAGE_VALIDATION', 'COLLECTION_VALIDATION', 'TRANSFORMATION',
  'HASH', 'DATABASE', 'LOCK_RELEASE', 'LOG', 'COMPLETE', 'RUN_STATE',
]);

// 원본 예외 문장과 임의 필드가 웹 응답으로 넘어오지 않도록 코드 형태만 허용
export const safeIngestionFailureSchema = z.strictObject({
  stage,
  reason: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  endpoint: z.enum(gov24Endpoints).optional(),
  pageNum: z.number().int().min(1).optional(),
  attempts: z.number().int().min(0).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  code: z.string().regex(/^[0-9A-Z]{5}$/).optional(),
}) satisfies z.ZodType<SafeIngestionFailure>;

/** DB 확정 건수를 모든 필수 항목과 PostgreSQL 정수 범위에 맞게 검사 */
export const ingestionRunResultSchema = z.strictObject({
  counts: z.strictObject({ NEW: count, CHANGED: count, UNCHANGED: count, MISSING: count }),
  reviewCreatedCount: count,
  reviewSupersededCount: count,
});

/** 실행 상세의 상태, DB 반영 증거, NULL 집계와 안전한 실패 정보를 검사 */
export const ingestionRunViewSchema = z.strictObject({
  id: uuid,
  source: z.enum(['youthcenter', 'gov24']),
  trigger: z.enum(['WEB', 'CLI', 'CRON']),
  requestId: uuid.nullable(),
  requestedBy: z.string().min(1).max(64).regex(/^\S+$/u).nullable(),
  status: z.enum(['ACCEPTED', 'RUNNING', 'SUCCESS', 'FAILED', 'INTERRUPTED']),
  stage,
  commitOutcome: z.enum(['NOT_COMMITTED', 'COMMITTED', 'UNKNOWN']),
  result: ingestionRunResultSchema.nullable(),
  failures: z.array(safeIngestionFailureSchema),
  acceptedAt: utcTime,
  startedAt: utcTime.nullable(),
  collectedAt: utcTime.nullable(),
  finishedAt: utcTime.nullable(),
  updatedAt: utcTime,
}).superRefine((run, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: 'custom', path: [path], message });

  // 결과와 수집 시각은 같은 트랜잭션에서 확정된 반영 증거로 함께 존재
  if (run.commitOutcome === 'COMMITTED') {
    if (run.result === null) issue('result', 'DB 반영 완료에는 확정 건수가 필요합니다.');
    if (run.collectedAt === null) issue('collectedAt', 'DB 반영 완료에는 수집 시각이 필요합니다.');
  } else if (run.result !== null || run.collectedAt !== null) {
    issue('result', 'DB 반영이 미확정이면 집계와 수집 시각은 NULL이어야 합니다.');
  }

  if (run.trigger === 'WEB' ? run.requestId === null || run.requestedBy === null
    : run.requestId !== null || run.requestedBy !== null) {
    issue('requestId', '웹 실행에만 요청 ID와 요청 관리자가 필요합니다.');
  }
  if (run.status === 'SUCCESS') {
    if (run.commitOutcome !== 'COMMITTED') issue('commitOutcome', '정상 종료에는 DB 반영 완료가 필요합니다.');
    if (run.failures.length !== 0) issue('failures', '정상 종료에는 실패 정보가 없어야 합니다.');
  }
  if ((run.status === 'FAILED' || run.status === 'INTERRUPTED') && run.failures.length === 0) {
    issue('failures', '오류 또는 중단에는 안전한 실패 정보가 필요합니다.');
  }
  if (run.status === 'ACCEPTED' && (run.startedAt !== null || run.finishedAt !== null || run.commitOutcome !== 'NOT_COMMITTED')) {
    issue('status', '접수 상태의 시작, 종료와 반영 값이 맞지 않습니다.');
  }
  if (run.status === 'RUNNING' && (run.startedAt === null || run.finishedAt !== null)) {
    issue('status', '진행 상태의 시작과 종료 시각이 맞지 않습니다.');
  }
  if ((run.status === 'SUCCESS' || run.status === 'FAILED') && run.finishedAt === null) {
    issue('finishedAt', '종료 상태에는 종료 시각이 필요합니다.');
  }
  if (run.status === 'SUCCESS' && run.startedAt === null) issue('startedAt', '정상 종료에는 시작 시각이 필요합니다.');
  if (run.status === 'INTERRUPTED' && run.finishedAt !== null) issue('finishedAt', '중단 시각은 갱신 시각으로 표시합니다.');

  // 시각의 존재하는 구간만 검사. 시작 전 실패와 중단에는 startedAt이 없을 수 있음
  if (run.updatedAt < run.acceptedAt) issue('updatedAt', '갱신 시각이 접수 시각보다 빠릅니다.');
  if (run.startedAt !== null && run.startedAt < run.acceptedAt) issue('startedAt', '시작 시각이 접수 시각보다 빠릅니다.');
  if (run.finishedAt !== null && run.finishedAt < (run.startedAt ?? run.acceptedAt)) issue('finishedAt', '종료 시각이 시작 전입니다.');
  if (run.collectedAt !== null && (run.startedAt === null || run.collectedAt < run.startedAt)) {
    issue('collectedAt', '수집 시각이 시작 전입니다.');
  }
}) satisfies z.ZodType<IngestionRunView>;

/** 같은 requestId의 중복 접수를 방지할 웹 시작 본문 검사 */
const availableSource = z.enum(['youthcenter', 'gov24']).optional();

export const ingestionRunRequestSchema = z.strictObject({
  source: availableSource, requestId: uuid,
}) satisfies z.ZodType<IngestionRunRequest>;

/** 실행 ID 경로 검사 */
export const ingestionRunIdSchema = uuid;

/** 원래 웹 요청 확인에 쓰는 선택적 requestId query 검사 */
export const ingestionStatusQuerySchema = z.strictObject({
  source: availableSource, requestId: uuid.optional(),
}) satisfies z.ZodType<IngestionStatusQuery>;

// HTTP query는 문자열만 허용해 배열로 전달되는 중복 키도 거부
const positivePage = z.string().regex(/^[0-9]+$/).transform(Number)
  .pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER));
const listLimit = positivePage.pipe(z.union([z.literal(20), z.literal(50), z.literal(100)]));

/** 실행 기록 목록의 페이지, 표시 개수와 안전한 offset 범위 검사 */
export const ingestionRunListQuerySchema = z.strictObject({
  source: availableSource,
  page: positivePage.default(1),
  limit: listLimit.default(20),
}).superRefine((query, context) => {
  if (!Number.isSafeInteger((query.page - 1) * query.limit)) {
    context.addIssue({ code: 'custom', path: ['page'], message: '페이지 범위가 너무 큽니다.' });
  }
}) satisfies z.ZodType<IngestionRunListQuery>;

/** 접수와 상세에서 동일한 실행 응답 검사 */
export const ingestionRunResponseSchema = z.strictObject({ run: ingestionRunViewSchema }) satisfies z.ZodType<IngestionRunResponse>;

/** 모든 실행 방식과 상태가 섞인 페이지 응답 검사 */
export const ingestionRunListResponseSchema = z.strictObject({
  items: z.array(ingestionRunViewSchema),
  pagination: z.strictObject({
    page: z.number().int().min(1),
    limit: z.union([z.literal(20), z.literal(50), z.literal(100)]),
    total: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    totalPages: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
}) satisfies z.ZodType<IngestionRunListResponse>;

/** 잠금 확인 불가와 접수 전 NULL을 구분하는 현재 상태 응답 검사 */
export const ingestionStatusResponseSchema = z.strictObject({
  source: z.enum(['youthcenter', 'gov24']),
  checkedAt: utcTime,
  isRunning: z.boolean().nullable(),
  activityWarning: z.enum(['STATE_UNVERIFIED', 'LOCK_WITHOUT_RUN']).nullable(),
  currentRun: ingestionRunViewSchema.nullable(),
  lastRun: ingestionRunViewSchema.nullable(),
  lastSuccessfulRun: ingestionRunViewSchema.nullable(),
  requestedRun: ingestionRunViewSchema.nullable(),
}).superRefine((status, context) => {
  // 마지막 정상 실행은 종료 상태만으로 판단하지 않고 DB 반영 증거까지 확인
  if (status.lastSuccessfulRun !== null && status.lastSuccessfulRun.status !== 'SUCCESS') {
    context.addIssue({ code: 'custom', path: ['lastSuccessfulRun'], message: '마지막 정상 실행은 성공 상태여야 합니다.' });
  }
}) satisfies z.ZodType<IngestionStatusResponse>;
