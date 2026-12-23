import type { JsonValue, Pagination, PolicySnapshot } from './admin.js';
import type { IngestionSource } from './admin-ingestion.js';
import type { DuplicateQuery } from './admin-duplicates.schema.js';

/** 원본에서 공개본, 검수 대기와 현재 그룹으로 이동하는 식별자 */
export interface DuplicateSide {
  sourcePolicyId: string;
  source: IngestionSource;
  externalId: string;
  title: string;
  policyId: string | null;
  pendingReviewId: string | null;
  groupId: string | null;
}

/** 저장한 판단과 그룹 상황을 반영한 현재 표시 상태 */
export interface DuplicateSummary {
  id: string;
  revision: number;
  decision: 'UNDECIDED' | 'SAME' | 'DISTINCT' | 'UNLINKED';
  state: NonNullable<DuplicateQuery['state']>;
  left: DuplicateSide;
  right: DuplicateSide;
  signals: string[];
  titleSimilarity: number;
  updatedAt: string;
}

export interface DuplicateListResponse {
  items: DuplicateSummary[];
  pagination: Pagination;
}

/** 그룹의 현재 대표, 구성원과 종료 후에도 남는 변경 이력 */
export interface DuplicateGroupView {
  id: string;
  status: 'ACTIVE' | 'CLOSED';
  revision: number;
  representativeSourcePolicyId: string | null;
  representativePolicyId: string | null;
  pendingRepresentativeContentHash: string | null;
  members: (DuplicateSide & { contentHash: string })[];
  history: JsonValue[];
}

/** 비교할 원본 한 쪽의 최신 내용과 승인 당시의 스냅샷 */
export interface DuplicateSideDetail extends DuplicateSide {
  latestSource: PolicySnapshot;
  currentPublished: (PolicySnapshot & { id: string }) | null;
  group: DuplicateGroupView | null;
}

/** 쌍의 원문, 근거와 비교 쌍 밖에 있는 기존 대표 */
export interface DuplicateDetail extends DuplicateSummary {
  left: DuplicateSideDetail;
  right: DuplicateSideDetail;
  evidence: Record<string, JsonValue>;
  history: JsonValue[];
  groupRepresentatives: {
    groupId: string;
    sourcePolicyId: string;
    contentHash: string;
    latestRaw: PolicySnapshot['raw'];
    publishedRaw: PolicySnapshot['raw'] | null;
  }[];
}
