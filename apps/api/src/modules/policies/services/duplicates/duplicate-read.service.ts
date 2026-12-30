import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DuplicateDetail, DuplicateGroupView, DuplicateListResponse, DuplicateQuery,
  DuplicateSide, DuplicateSideDetail, DuplicateSummary } from '@youth-kkultong/shared';
import { DataSource, type EntityManager } from 'typeorm';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';
import { DuplicateReviewRepository } from '../../repositories/duplicate-review.repository';
import { duplicateState, isUnresolved } from '../../rules/duplicates/duplicate-display-state';

/** 목록과 상세의 근거 코드와 현재 판단을 같은 규칙으로 표시 */
function buildSummary(
  pair: PolicyDuplicateRelation,
  left: DuplicateSide,
  right: DuplicateSide,
  recheckGroupIds: Set<string>
): DuplicateSummary {
  const { codes, titleScore } = pair.evidence;
  if (!Array.isArray(codes) || !codes.every((code) => typeof code === 'string') || typeof titleScore !== 'number') {
    throw new Error('중복 관계 근거가 올바르지 않습니다.');
  }
  const sameGroup = left.groupId !== null && left.groupId === right.groupId;

  return {
    id: pair.id,
    revision: pair.revision,
    decision: pair.decision,
    state: duplicateState(pair, sameGroup, left.groupId !== null && recheckGroupIds.has(left.groupId)),
    left,
    right,
    signals: codes,
    titleSimilarity: titleScore,
    updatedAt: pair.updatedAt.toISOString(),
  };
}

/** 중복 목록과 내용 검수에 같은 그룹 재검수 상태를 적용 */
export async function summarizePairs(
  manager: EntityManager, repository: DuplicateReviewRepository, pairs: PolicyDuplicateRelation[],
): Promise<DuplicateSummary[]> {
  if (!pairs.length) return [];
  // 각 관계의 양쪽 ID들의 관련 원본을 조회 (관계마다 원본 루프 조회 방지 (N+1))
  const ids = new Set(pairs.flatMap((pair) => [pair.leftSourcePolicyId, pair.rightSourcePolicyId]));
  const policyById = await repository.findPolicySummaries(manager, [...ids]);

  // 재검수 해야하는 그룹의 ID들 조회
  const recheckGroupIds = await repository.findRecheckGroupIds(manager);

  return pairs.map((pair) => buildSummary(
    pair,
    policyById.get(pair.leftSourcePolicyId)!,
    policyById.get(pair.rightSourcePolicyId)!,
    recheckGroupIds,
  ));
}

/** 쌍과 대표를 같은 시점의 자료로 조립하고 결정 직후에는 쓰기 트랜잭션을 재사용 */
@Injectable()
export class DuplicateReadService {
  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    @Inject(DuplicateReviewRepository) private readonly repository: DuplicateReviewRepository,
  ) {}

  /** 중복 관계 목록 조회: 상태 필터와 미확인 우선 정렬을 전체 결과에 적용한 후 페이지 분리 */
  list(query: DuplicateQuery): Promise<DuplicateListResponse> {
    // 트랜잭션: 시작 시점의 스냅샷을 기준으로 조회
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      // 지정한 조건에 맞는 관계들을 조회
      const pairs = await this.repository.pairs(manager, query);
      const summaries = await summarizePairs(manager, this.repository, pairs);
      // 상태를 지정하면 해당 상태만 남기고, 기본 목록에서는 비활성 관계를 제외
      const filteredPairs = summaries.filter((summary) => {
        if (query.state) return summary.state === query.state;

        return summary.state !== 'INACTIVE';
      });

      // 정렬 및 페이지네이션 (같은 우선순위 안에서는 DB의 마이크로초 시각과 ID 정렬을 유지)
      filteredPairs.sort((a, b) => Number(isUnresolved(b.state)) - Number(isUnresolved(a.state)));
      const { page, limit } = query;
      const start = (page - 1) * limit;
      const total = filteredPairs.length;
      return {
        items: filteredPairs.slice(start, start + limit),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    });
  }

  /** 그룹 정보를 조회: 대기 중에는 대표의 과거 승인본을 전환된 공개 대표로 표시하지 않도록 처리 */
  private async groupViews(manager: EntityManager, ids: string[]): Promise<DuplicateGroupView[]> {
    const groups = await this.repository.groups(manager, ids);
    return groups.map(({ id, status, revision, representativeSourcePolicyId, pendingRepresentativeContentHash,
      members, history }) => {
      const representative = members.find((member) => member.sourcePolicyId === representativeSourcePolicyId);
      return { id, status, revision, representativeSourcePolicyId, pendingRepresentativeContentHash, members, history,
        representativePolicyId: pendingRepresentativeContentHash ? null : representative?.policyId ?? null };
    });
  }

  /** 그룹 조회: 종료한 그룹도 빈 구성원과 최종 이력을 반환 */
  async group(id: string, manager?: EntityManager): Promise<DuplicateGroupView> {
    if (!manager) return this.db.transaction('REPEATABLE READ', (tx) => this.group(id, tx));
    const [group] = await this.groupViews(manager, [id]);
    if (!group) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
    return group;
  }

  /** 관계 상세 조회: 비교 대상 밖의 기존 대표가 있어도 관리자가 현재 원문과 승인본을 함께 확인할 수 있게 조립 */
  async detail(id: string, manager?: EntityManager): Promise<DuplicateDetail> {
    // 호출부의 트랜잭션을 전달받아 재사용. 없으면 새 트랜잭션을 열어 재귀호출 (시작 시점의 스냅샷을 기준으로 조회)
    if (!manager) return this.db.transaction('REPEATABLE READ', (tx) => this.detail(id, tx));

    // 중복 관계와 양쪽 원본의 소속 그룹 ID를 함께 조회
    const result = await this.repository.findPairWithGroupIds(manager, id);
    if (!result) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });

    const { pair, groupIds } = result;
    const pairIds = [pair.leftSourcePolicyId, pair.rightSourcePolicyId];

    // 그룹 정보 조회
    const groups = await this.groupViews(manager, groupIds);

    // 추가 조회가 필요한 대표 정책 선별: 대표가 존재하면서, 그 대표가 현재 비교하는 정책에 포함되지 않는가?
    // 예시: A, B, C가 같은 그룹. B가 대표라면 A-C 비교에도 B의 원문을 포함
    const extraRepresentatives: { groupId: string; sourcePolicyId: string }[] = [];
    for (const group of groups) {
      const representativeId = group.representativeSourcePolicyId;
      if (!representativeId || pairIds.includes(representativeId)) continue;

      extraRepresentatives.push({ groupId: group.id, sourcePolicyId: representativeId });
    }
    const representativeIds = extraRepresentatives.map((representative) => representative.sourcePolicyId);

    // 해당 ID 목록의 원본 일괄 조회 후, 응답을 포맷팅하여 리턴
    const snapshots = await this.repository.snapshots(manager, [...pairIds, ...representativeIds]);

    const buildPolicyDetail = (sourceId: string): DuplicateSideDetail => {
      const { contentHash, latestRaw, publishedHash, publishedRaw, ...summary } = snapshots.get(sourceId)!;
      const currentPublished = summary.policyId && publishedHash && publishedRaw
        ? { id: summary.policyId, contentHash: publishedHash, raw: publishedRaw }
        : null;

      return {
        ...summary,
        latestSource: { contentHash, raw: latestRaw },
        currentPublished,
        group: groups.find((group) => group.id === summary.groupId) ?? null,
      };
    };
    const left = buildPolicyDetail(pair.leftSourcePolicyId);
    const right = buildPolicyDetail(pair.rightSourcePolicyId);
    const groupRepresentatives = extraRepresentatives.map(({ groupId, sourcePolicyId }) => {
      const { contentHash, latestRaw, publishedRaw } = snapshots.get(sourcePolicyId)!;
      return { groupId, sourcePolicyId, contentHash, latestRaw, publishedRaw };
    });
    const recheckGroupIds = await this.repository.findRecheckGroupIds(manager);

    return {
      ...buildSummary(pair, left, right, recheckGroupIds),
      left,
      right,
      evidence: pair.evidence,
      history: pair.history,
      groupRepresentatives,
    };
  }
}
