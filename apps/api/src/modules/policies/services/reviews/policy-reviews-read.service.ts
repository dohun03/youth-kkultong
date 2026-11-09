import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { AdminReviewDetail, AdminReviewQuery, PolicySnapshot, ReviewClassification, ReviewImportance, ReviewListItem, ReviewListResponse } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';
import { calculatePolicyFieldDiff } from '../../rules/reviews/policy-field-diff';
import { getPolicyReviewConflict } from '../../rules/reviews/policy-review-eligibility';
import { calculatePolicyReviewImportance } from '../../rules/reviews/policy-review-importance';

/** 전체 대기의 페이지, 검색과 중요도 정렬 조건 */
export interface PendingReviewListQuery extends Pick<AdminReviewQuery, 'page' | 'limit' | 'kind' | 'keyword' | 'sourcePolicyId'> {
  importance?: ReviewImportance;
  sort?: 'IMPORTANCE' | 'OLDEST' | 'NEWEST';
}

/** 분류 요약을 포함하고 원문은 제외한 대기 목록 결과 */
export interface PendingReviewListResponse extends ReviewListResponse {
  items: (ReviewListItem & ReviewClassification)[];
}

/** 관리자 검수 목록과 당시 스냅샷 및 현재 상태를 비교하는 상세 응답 조립 */
@Injectable()
export class PolicyReviewsReadService {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(PolicyReviewRepository) private readonly reviews: PolicyReviewRepository,
  ) {}

  /** 필터를 적용한 검수 목록과 페이지 정보 반환 */
  async findList(query: AdminReviewQuery): Promise<ReviewListResponse> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { rows, total } = await this.reviews.findReviewList(this.dataSource.manager, query);
    return {
      items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString(), closedAt: row.closedAt?.toISOString() ?? null })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** 전체 대기의 중요도와 정렬 및 건수를 계산한 뒤 마지막에 페이지 분리 */
  async findPendingList(query: PendingReviewListQuery): Promise<PendingReviewListResponse> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sort = query.sort ?? 'IMPORTANCE';

    // DB에서 조건에 맞는 대기(Pending) 상태의 (메타정보 / 기준본 스냅샷 / 최신 스냅샷) 전체 조회
    const rows = await this.reviews.findPendingReviewList(this.dataSource.manager, query);

    // 후보별 중요도 계산
    const classified = rows.map(({ rawSnapshot, baseRawSnapshot, ...row }) => ({
      ...row,
      ...calculatePolicyReviewImportance(row.kind, baseRawSnapshot, rawSnapshot),
    }));
    // 중요도 필터 적용
    const filtered = query.importance
      ? classified.filter((row) => row.importance === query.importance) : classified;

    // 정렬 진행
    const importanceOrder = { HIGH: 0, NORMAL: 2, LOW: 3 };
    filtered.sort((left, right) => {
      // 중요도 정렬: 중요 -> 신규 -> 일반 -> 경미 변경 순서. 같은 그룹은 오래된 후보부터 처리
      if (sort === 'IMPORTANCE') {
        const groupDifference =
        (left.importance === null ? 1 : importanceOrder[left.importance])
          - (right.importance === null ? 1 : importanceOrder[right.importance]);
        if (groupDifference !== 0) return groupDifference;
      }
      const timeDifference = left.createdAt.getTime() - right.createdAt.getTime();
      if (timeDifference !== 0) return sort === 'NEWEST' ? -timeDifference : timeDifference;

      // 동률 UUID는 소문자 문자열 오름차순으로 비교
      const leftId = left.id.toLowerCase();
      const rightId = right.id.toLowerCase();
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });

    // 전체 건수 계산
    const total = filtered.length;

    // 해당 페이지만 계산 후 반환
    return {
      items: filtered.slice((page - 1) * limit, page * limit)
        .map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
          closedAt: row.closedAt?.toISOString() ?? null,
        })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** 같은 읽기 시점의 데이터로 보관된 스냅샷, 최신 상태, 검수 가능 여부 반환 */
  async findById(id: string): Promise<AdminReviewDetail> {
    // 성공 시 COMMIT, 실패 시 ROLLBACK을 수행하고 전용 연결을 반환
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      await manager.query('SET TRANSACTION READ ONLY');
      const detail = await this.reviews.findReviewDetail(manager, id);
      if (!detail) throw new NotFoundException({ code: 'REVIEW_NOT_FOUND' });
      const { review, sourcePolicy, publicPolicy, latestPendingReviewId } = detail;

      // 목록과 상세 모두 보관 당시의 제목을 제공
      const item: ReviewListItem = {
        id: review.id,
        sourcePolicyId: review.sourcePolicyId,
        source: sourcePolicy.source,
        externalId: sourcePolicy.externalId,
        title: review.rawSnapshot.plcyNm as string,
        kind: review.kind,
        status: review.status,
        contentHash: review.contentHash,
        baseContentHash: review.baseContentHash,
        createdAt: review.createdAt.toISOString(),
        closedAt: review.closedAt?.toISOString() ?? null,
        reviewedBy: review.reviewedBy,
        rejectionReason: review.rejectionReason,
        supersededReason: review.supersededReason,
      };

      return {
        review: item,
        // 후보 생성 당시 공개본의 스냅샷. 신규면 null
        base: review.baseRawSnapshot === null ? null : {
          contentHash: review.baseContentHash!,
          raw: review.baseRawSnapshot,
        },
        // 승인해서 공개하려는 변경본의 스냅샷
        target: {
          contentHash: review.contentHash,
          raw: review.rawSnapshot,
        },
        // 현재 공개 중인 정책
        currentPublished: publicPolicy === null ? null : {
          // JSONB에 저장된 공개 원문을 공용 JSON 응답 타입으로 전달
          id: publicPolicy.id,
          contentHash: publicPolicy.contentHash,
          raw: publicPolicy.rawJson as PolicySnapshot['raw'],
          viewCount: publicPolicy.viewCount,
        },
        // 가장 최근 수집 원본의 해시·조회수·누락 정보
        latestSource: {
          contentHash: sourcePolicy.contentHash,
          viewCount: sourcePolicy.viewCount,
          lastCollectedAt: sourcePolicy.lastCollectedAt?.toISOString() ?? null,
          missingCount: sourcePolicy.missingCount,
        },
        // base와 target 사이의 필드 차이
        changedFields: calculatePolicyFieldDiff(review.baseRawSnapshot, review.rawSnapshot),
        // 같은 정책의 최신 대기 후보 ID
        latestPendingReviewId,
        // 지금 승인·거절할 수 있는 상태인지
        canReview: getPolicyReviewConflict({ review, sourcePolicy, publicPolicy }) === null,
      };
    });
  }
}
