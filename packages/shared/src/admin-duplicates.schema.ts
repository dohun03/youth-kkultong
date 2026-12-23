import { z } from 'zod';

export const duplicateIdSchema = z.uuid().toLowerCase();
const revision = z.number().int().positive();
const reason = z.string().trim().min(1).max(1000);
const page = z.string().regex(/^\d+$/).transform(Number).pipe(revision);
const representative = {
  representativeSourcePolicyId: duplicateIdSchema,
  representativeContentHash: z.string().regex(/^[a-f0-9]{64}$/),
};

/** 원본과 출처, 현재 표시 상태로 중복 관계 목록을 조회 */
export const duplicateQuerySchema = z.strictObject({
  sourcePolicyId: duplicateIdSchema.optional(),
  source: z.enum(['youthcenter', 'gov24']).optional(),
  state: z.enum(['PENDING', 'REVIEW_REQUIRED', 'CONFIRMED', 'DISTINCT', 'UNLINKED', 'SAME_GROUP', 'INACTIVE']).optional(),
  page: page.default(1),
  limit: page.pipe(z.union([z.literal(20), z.literal(50), z.literal(100)])).default(20),
});

/** 그룹 구성 변경 시 양쪽 그룹 버전과 확인한 대표 원본을 함께 검사 */
export const relationDecisionSchema = z.union([
  z.strictObject({ action: z.enum(['REOPEN', 'MARK_DISTINCT']), revision, reason }),
  z.strictObject({ action: z.literal('CONFIRM_SAME'), revision, reason,
    groupRevisions: z.array(z.strictObject({ id: duplicateIdSchema, revision })).max(2).optional(),
    representativeSourcePolicyId: representative.representativeSourcePolicyId.optional(),
    representativeContentHash: representative.representativeContentHash.optional(),
  }).refine((value) => !!value.representativeSourcePolicyId === !!value.representativeContentHash),
]);

/** 후임 대표를 고르는 해제 요청에는 원본 ID와 해시를 모두 요구 */
const remove = { action: z.literal('REMOVE_MEMBER'), revision, reason, sourcePolicyId: duplicateIdSchema };
export const groupDecisionSchema = z.union([
  z.strictObject({ action: z.literal('SET_REPRESENTATIVE'), revision, reason, ...representative }),
  z.strictObject(remove),
  z.strictObject({ ...remove, ...representative }),
]);

export type DuplicateQuery = z.output<typeof duplicateQuerySchema>;
export type RelationDecision = z.output<typeof relationDecisionSchema>;
export type GroupDecision = z.output<typeof groupDecisionSchema>;
