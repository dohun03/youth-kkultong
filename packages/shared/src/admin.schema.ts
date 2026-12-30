import { categoryCodes } from './admin.js';
import { z } from 'zod';
import type {
  AdminLoginRequest, AdminReviewQuery, BatchRejectRequest, BatchReviewRequest, BatchReviewStatusRequest, MissingPolicyQuery,
  RejectReviewRequest, ReviewActionRequest,
} from './admin.js';

// 해시는 공백 제거·대소문자 변환 없이 검사한다. 화면에서 확인한 원래 값을 그대로 비교한다.
const contentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const keywordSchema = z.string().trim().max(100).optional();

// query는 문자열만 받는다. 숫자 강제 변환 전에 검사해 빈 값·부호·소수·배열을 거부한다.
// HTTP query 파서가 중복 키를 배열로 전달하므로 같은 키를 여러 번 보낸 값도 통과하지 못한다.
const positiveQueryInteger = z.string().regex(/^\d+$/).transform(Number)
  .pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER));

/** 로그인 식별자의 공백과 길이를 검사하고 비밀번호의 원래 공백은 보존한다. */
export const adminLoginSchema = z.strictObject({
  username: z.string().min(1).max(64).regex(/^\S+$/u),
  password: z.string().min(1).max(256),
}) satisfies z.ZodType<AdminLoginRequest>;

/** 로그아웃은 빈 JSON 객체만 받는다. 임의 필드나 누락된 본문은 허용하지 않는다. */
export const adminLogoutSchema = z.strictObject({});

/** 상세·승인·거절 경로의 검수 ID는 기존 공개 API와 같은 UUID 형식으로 검사한다. */
export const adminReviewIdSchema = z.uuid();

/** 개별 처리와 일괄 항목에서 두 해시를 검사한다. 신규 후보의 기준 해시도 생략하지 않고 명시적 NULL로 받는다. */
export const reviewHashesSchema = z.strictObject({
  contentHash: contentHashSchema,
  baseContentHash: contentHashSchema.nullable(),
});

export const reviewActionSchema = reviewHashesSchema.extend({
  confirmYouthRelevance: z.literal(true),
}) satisfies z.ZodType<ReviewActionRequest>;

/** 거절 사유는 앞뒤 공백만 제거하고 원문을 텍스트로 보존한다. */
export const rejectReviewSchema = reviewHashesSchema.extend({
  reason: z.string().trim().min(1).max(1000),
}) satisfies z.ZodType<RejectReviewRequest>;

// 신규 일괄 계약의 ID만 정규화하고 기존 개별 API의 UUID 동작은 유지
const batchReviewIdSchema = adminReviewIdSchema.transform((id) => id.toLowerCase());

/** 정규화된 ID의 중복 위치를 표시해 전체 일괄 요청을 거부 */
function checkDuplicateReviewIds(ids: string[], context: z.RefinementCtx, idField?: 'id'): void {
  const seen = new Set<string>();
  ids.forEach((id, index) => {
    if (seen.has(id)) {
      context.addIssue({ code: 'custom', path: idField ? [index, idField] : [index], message: '같은 검수 ID를 중복해서 보낼 수 없습니다.' });
    }
    seen.add(id);
  });
}

const batchReviewItemsSchema = z.array(reviewHashesSchema.extend({ id: batchReviewIdSchema }))
  .min(1).max(100).superRefine((items, context) => checkDuplicateReviewIds(items.map((item) => item.id), context, 'id'));

/** 일괄 승인은 후보 ID와 기존 검수 해시 계약을 1~100건 검증 */
export const batchReviewSchema = z.strictObject({
  items: batchReviewItemsSchema,
  confirmYouthRelevance: z.literal(true),
}) satisfies z.ZodType<BatchReviewRequest>;

/** 일괄 거절은 기존 거절 사유의 trim과 길이 규칙을 공통 사유에 재사용 */
export const batchRejectSchema = z.strictObject({
  items: batchReviewItemsSchema,
  reason: rejectReviewSchema.shape.reason,
}) satisfies z.ZodType<BatchRejectRequest>;

/** 현재 상태 재조회는 정규화 후 중복 없는 UUID 1~100개를 검증 */
export const batchReviewStatusSchema = z.strictObject({
  ids: z.array(batchReviewIdSchema).min(1).max(100)
    .superRefine((ids, context) => checkDuplicateReviewIds(ids, context)),
}) satisfies z.ZodType<BatchReviewStatusRequest>;

/** 관리자 목록은 20, 50, 100건 중 하나로 조회 */
const adminListLimit = positiveQueryInteger.pipe(z.union([z.literal(20), z.literal(50), z.literal(100)]));

/** 대기와 이력의 query를 구분해 검증하고 대기에는 기본 중요도 정렬을 적용 */
export const adminReviewQuerySchema = z.strictObject({
  page: positiveQueryInteger.default(1),
  limit: adminListLimit.default(20),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED', 'PROCESSED']).default('PENDING'),
  kind: z.enum(['NEW', 'CHANGED']).optional(),
  keyword: keywordSchema,
  source: z.enum(['youthcenter', 'gov24']).optional(),
  category: z.enum(categoryCodes).optional(),
  duplicateState: z.enum(['UNRESOLVED', 'RESOLVED', 'NONE']).optional(),
  quality: z.enum(['HAS_WARNING', 'NO_WARNING']).optional(),
  duplicateGroupId: z.uuid().optional(),
  sourcePolicyId: z.uuid().optional(),
  importance: z.enum(['HIGH', 'NORMAL', 'LOW']).optional(),
  sort: z.enum(['IMPORTANCE', 'OLDEST', 'NEWEST']).optional(),
}).superRefine((query, context) => {
  if (query.status === 'PENDING') {
    if (query.kind === 'NEW' && query.importance !== undefined) {
      context.addIssue({ code: 'custom', path: ['importance'], message: '신규 후보에는 변경 중요도를 지정할 수 없습니다.' });
    }
    // 페이지 분리의 곱셈이 정수 정밀도를 잃기 전에 요청 단계에서 거부
    if (!Number.isSafeInteger(query.page * query.limit)) {
      context.addIssue({ code: 'custom', path: ['page'], message: '페이지 범위가 너무 큽니다.' });
    }
  } else {
    for (const key of ['duplicateState', 'quality', 'duplicateGroupId'] as const) {
      if (query[key] !== undefined) context.addIssue({ code: 'custom', path: [key], message: '대기 전용 조건입니다.' });
    }
    // 처리 이력은 기존 정렬 기준을 유지
    if (query.importance !== undefined) context.addIssue({ code: 'custom', path: ['importance'], message: '이력에는 중요도 필터를 지정할 수 없습니다.' });
    if (query.sort !== undefined) context.addIssue({ code: 'custom', path: ['sort'], message: '이력에는 정렬 조건을 지정할 수 없습니다.' });
  }
}).transform((query) => query.status === 'PENDING'
  ? { ...query, sort: query.sort ?? 'IMPORTANCE' as const } : query) satisfies z.ZodType<AdminReviewQuery>;

/** 누락 query의 양의 정수 페이지, 공통 표시 개수와 최소 누락 횟수를 검사 */
export const missingPolicyQuerySchema = z.strictObject({
  page: positiveQueryInteger.default(1),
  limit: adminListLimit.default(20),
  keyword: keywordSchema,
  source: z.enum(['youthcenter', 'gov24']).optional(),
  minMissingCount: positiveQueryInteger.pipe(z.number().max(2_147_483_647)).default(1),
}) satisfies z.ZodType<MissingPolicyQuery>;
