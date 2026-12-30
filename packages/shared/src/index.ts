// 공개 정책·메타·관리자 API 계약과 입력 검증을 공용 패키지에서 내보낸다.
export type {
  AdminIdentity, AdminLoginRequest, AdminReviewDetail, AdminReviewQuery,
  BatchRejectRequest, BatchReviewItem, BatchReviewRequest, BatchReviewResponse, BatchReviewResult,
  BatchReviewStatusRequest, BatchReviewStatusResponse,
  CollectionResult, JsonValue, MissingPolicyItem, MissingPolicyQuery, MissingPolicyResponse,
  Pagination, PolicyFieldDiff, PolicySnapshot, RejectReviewRequest,
  CategoryCode, QualityWarning, ReviewHashes, ReviewActionRequest, ReviewActionResponse, ReviewClassification, ReviewImportance, ReviewKind, ReviewListItem,
  ReviewListResponse, ReviewSort, ReviewStatus, SupersededReason,
} from './admin.js';
export {
  adminLoginSchema, adminLogoutSchema, adminReviewIdSchema, adminReviewQuerySchema,
  batchRejectSchema, batchReviewSchema, batchReviewStatusSchema,
  missingPolicyQuerySchema, rejectReviewSchema, reviewHashesSchema, reviewActionSchema,
} from './admin.schema.js';
export { gov24Endpoints } from './admin-ingestion.js';
export type {
  Gov24Endpoint, IngestionCommitOutcome, IngestionRunListQuery, IngestionRunListResponse, IngestionRunRequest,
  IngestionRunResponse, IngestionRunResult, IngestionRunStage, IngestionRunStatus, IngestionRunTrigger,
  IngestionRunView, IngestionSource,
  IngestionStatusQuery, IngestionStatusResponse, SafeIngestionFailure,
} from './admin-ingestion.js';
export {
  ingestionRunIdSchema, ingestionRunListQuerySchema, ingestionRunListResponseSchema,
  ingestionRunRequestSchema, ingestionRunResponseSchema, ingestionRunResultSchema,
  ingestionRunViewSchema, ingestionStatusQuerySchema, ingestionStatusResponseSchema,
  safeIngestionFailureSchema,
} from './admin-ingestion.schema.js';
export type { EligibilityCodeOption, EligibilityCodesResponse, RegionOption } from './meta.js';
export { createPolicySearchSchema } from './policy-search.schema.js';
export type { PolicySearchCodes } from './policy-search.schema.js';
export type {
  ApplicationStatus,
  MatchTag,
  PolicyCard,
  PolicyDetail,
  PolicySearchRequest,
  PolicySearchResponse,
  SortKey,
  UserConditions,
} from './policies.js';

export { parsePolicyCategories } from './policy-categories.js';
export type {
  DuplicateSide, DuplicateSideDetail, DuplicateSummary, DuplicateListResponse, DuplicateDetail, DuplicateGroupView,
} from './admin-duplicates.js';
export {
  duplicateIdSchema, duplicateQuerySchema, relationDecisionSchema, groupDecisionSchema,
} from './admin-duplicates.schema.js';
export type { DuplicateQuery, RelationDecision, GroupDecision } from './admin-duplicates.schema.js';
