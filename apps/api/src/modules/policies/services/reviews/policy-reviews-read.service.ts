import { gov24ConditionLabels } from '../../../ingestion/sources/gov24/gov24-fields';
import { RegionRepository } from '../../../meta/repositories/region.repository';
import { inspectSnapshot } from '../../rules/reviews/review-snapshot';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AdminReviewDetail, AdminReviewQuery, BatchReviewStatusResponse, PolicySnapshot, ReviewListItem, ReviewListResponse } from '@youth-kkultong/shared';
import { DataSource } from 'typeorm';
import { CLEANUP_WAIT_MS, discardPostgresConnection, waitForDb, type PostgresClient } from '../../../../database/postgres-connection';
import { PolicyReviewRepository } from '../../repositories/policy-review.repository';
import { calculatePolicyFieldDiff } from '../../rules/reviews/policy-field-diff';
import { getPolicyReviewConflict } from '../../rules/reviews/policy-review-eligibility';
import { calculatePolicyReviewImportance, reviewFieldGrade } from '../../rules/reviews/policy-review-importance';

// 상태 재조회에 사용하는 응답 대기 상한
const STATUS_CONNECTION_WAIT_MS = 5000;
const STATUS_QUERY_WAIT_MS = 30000;

/** 관리자 검수 목록과 당시 스냅샷 및 현재 상태를 비교하는 상세 응답 조립 */
@Injectable()
export class PolicyReviewsReadService {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(PolicyReviewRepository) private readonly reviews: PolicyReviewRepository,
    @Inject(RegionRepository) private readonly regions = new RegionRepository(),
  ) {}

  /** 후보들의 현재 상태를 요청 ID 순서대로 조회 및 반환 */
  async findBatchStatus(ids: string[]): Promise<BatchReviewStatusResponse> {
    // ==== 변수 선언 ==== //

    const runner = this.dataSource.createQueryRunner();
    let client: PostgresClient | undefined;
    let stopped = false; // 타임아웃 등 문제 발생 시 전체 흐름을 강제 중단하는 플래그
    let stage = 'CONNECT'; // 오류 상태 구분
    const timeout = Object.assign(new Error('OPERATION_TIMEOUT'), { code: 'ETIMEDOUT' });

    // ==== 함수 선언 ==== //

    /** 지정된 시간까지 작업을 기다리고, 초과하면 중단 표시와 시간 초과 오류를 전달 */
    async function bounded<T>(
      operation: () => Promise<T>,
      milliseconds: number
    ): Promise<T> {
      return waitForDb(Promise.resolve().then(operation), milliseconds, () => {
        stopped = true;
        return timeout;
      });
    }

    /** 로그 기록 (발생 단계 + 시간 초과 여부만) */
    function logCleanup(stage: string, error?: unknown): void {
      try {
        Logger.error(`검수 상태 조회 오류: ${stage} / ${error === timeout ? 'OPERATION_TIMEOUT' : 'OPERATION_FAILED'}`,'PolicyReviewsReadService');
      } catch { /* 로거 실패는 영향 X */ }
    }

    /** 문제가 생긴 소켓을 종료하고 해당 연결을 DB 풀에서 제거 */
    async function discard(): Promise<void> {
      stopped = true;
      if (!client) return;

      try {
        await discardPostgresConnection(runner, client, {
          reason: timeout,
          timeoutError: timeout,
          onSocketError: (error) => logCleanup('SOCKET_CLOSE', error),
        });
      } catch (error) {
        logCleanup('DISCARD', error);
      }
    }

    // ==== 로직 실행 ==== //

    try {
      // [1단계] 최대 5초 동안 DB 연결 확보
      await bounded(async () => {
        client = await runner.connect();

        // 이미 시간 초과로 종료된 요청이 뒤늦게 연결을 얻었다면 바로 폐기
        if (stopped) {
          await discard();
          throw timeout;
        }
      }, STATUS_CONNECTION_WAIT_MS);

      // [2단계] 후보들의 상태와 처리 정보를 한 SELECT로 조회 (최대 30초 대기)
      stage = 'READ';
      const rows = await bounded(
        () => this.reviews.findBatchStatus(runner.manager, ids),
        STATUS_QUERY_WAIT_MS
      );
      if (stopped) throw timeout;

      // [3단계] DB 반환 순서와 관계없이 요청한 ID 순서대로 응답 구성 (Map에 ID별 조회 결과를 보관)
      const byId = new Map(rows.map((row) => [row.id, row]));
      return {
        checkedAt: new Date().toISOString(),
        items: ids.map((id) => {
          const row = byId.get(id);
          if (!row) return { id, found: false as const };

          // 현재 관측한 상태와 처리 정보를 반환
          return {
            id,
            found: true as const,
            status: row.status,
            contentHash: row.contentHash,
            baseContentHash: row.baseContentHash,
            reviewedBy: row.reviewedBy,
            closedAt: row.closedAt?.toISOString() ?? null,
            rejectionReason: row.rejectionReason,
            supersededReason: row.supersededReason
          };
        }),
      };

    } catch (error) {
      // 시간 초과 단계를 기록하고 연결을 폐기한 뒤 원래 오류 전달
      if (error === timeout) logCleanup(stage, error);
      await discard();
      throw error;
    } finally {
      // [4단계] 정상 조회가 끝났다면 최대 5초 동안 연결을 풀에 반환
      // 이미 discard()로 폐기한 연결은 stopped=true이므로 아래 반환을 건너뜀
      if (!stopped) {
        try {
          await bounded(() => runner.release(), CLEANUP_WAIT_MS);
        } catch (error) {
          // 반환 실패 시 연결을 폐기하며, 앞서 확인한 조회 결과는 유지
          logCleanup('RELEASE', error);
          await discard();
        }
      }
    }
  }

  /** 필터를 적용한 검수 목록과 페이지 정보 반환 */
  async findList(query: AdminReviewQuery): Promise<ReviewListResponse> {
    // 대기 목록은 별도 분기처리
    if (query.status === undefined || query.status === 'PENDING') {
      return this.findPendingList(query);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { rows, total } = await this.reviews.findReviewList(this.dataSource.manager, query);
    return {
      items: rows.map(({ rawSnapshot, baseRawSnapshot, ...row }) => ({
        ...row, ...calculatePolicyReviewImportance(row.kind, baseRawSnapshot, rawSnapshot, row.source),
        createdAt: row.createdAt.toISOString(), closedAt: row.closedAt?.toISOString() ?? null,
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** 전체 대기의 중요도와 정렬 및 건수를 계산한 뒤 마지막에 페이지 분리 */
  async findPendingList(query: Omit<AdminReviewQuery, 'status'>): Promise<ReviewListResponse> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sort = query.sort ?? 'IMPORTANCE';

    // DB에서 조건에 맞는 대기 후보의 메타정보와 검수 당시 기준본 및 변경본을 전체 조회
    const rows = await this.reviews.findPendingReviewList(this.dataSource.manager, query);

    // 후보별 중요도 계산
    const classified = rows.map(({ rawSnapshot, baseRawSnapshot, ...row }) => ({
      ...row,
      ...calculatePolicyReviewImportance(row.kind, baseRawSnapshot, rawSnapshot, row.source),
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

      const { source, externalId } = sourcePolicy;
      const active = source === 'youthcenter' ? await this.regions.findActive(manager) : [];
      const regions = new Map(active.map((region) => [region.code, { ...region, isActive: true }]));
      const raw = review.rawSnapshot;
      const title = source === 'gov24' ? (raw?.serviceList as PolicySnapshot['raw'])?.['서비스명'] : raw?.plcyNm;
      const candidate = inspectSnapshot(sourcePolicy, raw, review.contentHash, regions);
      const latestSourceRaw = sourcePolicy.rawJson as PolicySnapshot['raw'];
      const latest = inspectSnapshot(sourcePolicy, latestSourceRaw, sourcePolicy.contentHash, regions);
      const changedFields = calculatePolicyFieldDiff(review.baseRawSnapshot, raw, source);
      const classification = calculatePolicyReviewImportance(review.kind, review.baseRawSnapshot, raw, source, changedFields);
      // 기준본과 변경본은 각각 보관 당시 해시로 확인. 이후 수집한 원문은 경고만 따로 계산
      if (review.kind === 'CHANGED' && (!candidate.valid || !review.baseRawSnapshot || !review.baseContentHash
        || !inspectSnapshot(sourcePolicy, review.baseRawSnapshot, review.baseContentHash, regions).valid)) {
        classification.importance = 'HIGH';
        classification.classificationWarning = 'INVALID_REVIEW_SNAPSHOT';
      }

      // 목록과 상세 모두 보관 당시의 제목을 제공
      const item: ReviewListItem = {
        id: review.id,
        sourcePolicyId: review.sourcePolicyId,
        source: sourcePolicy.source,
        externalId: sourcePolicy.externalId,
        title: typeof title === 'string' && title.trim() ? title : externalId,
        kind: review.kind,
        status: review.status,
        contentHash: review.contentHash,
        baseContentHash: review.baseContentHash,
        createdAt: review.createdAt.toISOString(),
        closedAt: review.closedAt?.toISOString() ?? null,
        reviewedBy: review.reviewedBy,
        rejectionReason: review.rejectionReason,
        supersededReason: review.supersededReason,
        ...classification,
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
        },
        // 가장 최근 수집 원본의 해시와 누락 정보
        latestSource: {
          contentHash: sourcePolicy.contentHash,
          lastCollectedAt: sourcePolicy.lastCollectedAt?.toISOString() ?? null,
          missingCount: sourcePolicy.missingCount,
        },
        // base와 target 사이의 필드 차이
        changedFields,
        conditionLabels: source === 'gov24' ? gov24ConditionLabels : {},
        fieldImportance: Object.fromEntries(changedFields.map(({ key }) => [key, reviewFieldGrade(source, key) ?? 'HIGH'])),
        // 같은 정책의 최신 대기 후보 ID
        latestPendingReviewId,
        qualityWarnings: candidate.warnings,
        latestSourceWarnings: latest.warnings,
        latestSourceRaw,
        // 해시와 신원이 일치해도 기준본과 실질적인 차이가 없으면 검수 불가
        canReview: candidate.valid && latest.valid && !classification.classificationWarning
          && getPolicyReviewConflict({ review, sourcePolicy, publicPolicy }) === null,
      };
    });
  }
}
