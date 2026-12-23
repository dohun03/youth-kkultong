import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DuplicateDetail, DuplicateGroupView, DuplicateListResponse, DuplicateQuery,
  DuplicateSide, DuplicateSideDetail, DuplicateSummary } from '@youth-kkultong/shared';
import { DataSource, type EntityManager } from 'typeorm';
import type { PolicyDuplicateRelation } from '../../entities/policy-duplicate-relation.entity';
import { DuplicateReviewRepository } from '../../repositories/duplicate-review.repository';
import { duplicateState, isUnresolved } from '../../rules/reviews/duplicate-display-state';

/** 목록과 상세의 근거 코드와 현재 판단을 같은 규칙으로 표시 */
function summarize(pair: PolicyDuplicateRelation, left: DuplicateSide, right: DuplicateSide,
  underReview: Set<string>): DuplicateSummary {
  const { codes, titleScore } = pair.evidence;
  if (!Array.isArray(codes) || !codes.every((code) => typeof code === 'string') || typeof titleScore !== 'number') {
    throw new Error('중복 관계 근거가 올바르지 않습니다.');
  }
  const sameGroup = left.groupId !== null && left.groupId === right.groupId;
  return {
    id: pair.id, revision: pair.revision, decision: pair.decision,
    state: duplicateState(pair, sameGroup, left.groupId !== null && underReview.has(left.groupId)),
    left, right, signals: codes, titleSimilarity: titleScore, updatedAt: pair.updatedAt.toISOString(),
  };
}

/** 쌍과 대표를 같은 시점의 자료로 조립하고 결정 직후에는 쓰기 트랜잭션을 재사용 */
@Injectable()
export class DuplicateReadService {
  constructor(
    @Inject(DataSource) private readonly db: DataSource,
    @Inject(DuplicateReviewRepository) private readonly repository: DuplicateReviewRepository,
  ) {}

  /** 상태 필터와 미확인 우선 정렬을 전체 결과에 적용한 후 페이지 분리 */
  list(query: DuplicateQuery): Promise<DuplicateListResponse> {
    return this.db.transaction('REPEATABLE READ', async (manager) => {
      const pairs = await this.repository.pairs(manager, query);
      const ids = new Set(pairs.flatMap((pair) => [pair.leftSourcePolicyId, pair.rightSourcePolicyId]));
      const sides = await this.repository.sides(manager, [...ids]);
      const underReview = await this.repository.groupsUnderReview(manager);
      const results = pairs.map((pair) => summarize(pair,
        sides.get(pair.leftSourcePolicyId)!, sides.get(pair.rightSourcePolicyId)!, underReview,
      )).filter(({ state }) => query.state ? state === query.state : state !== 'INACTIVE');
      // 같은 우선순위 안에서는 DB의 마이크로초 시각과 ID 정렬을 유지
      results.sort((a, b) => Number(isUnresolved(b.state)) - Number(isUnresolved(a.state)));
      const { page, limit } = query;
      const start = (page - 1) * limit;
      return { items: results.slice(start, start + limit),
        pagination: { page, limit, total: results.length, totalPages: Math.ceil(results.length / limit) } };
    });
  }

  /** 대기 중에는 대표의 과거 승인본을 전환된 공개 대표로 표시하지 않도록 처리 */
  private async groupViews(manager: EntityManager, ids: string[]): Promise<DuplicateGroupView[]> {
    const groups = await this.repository.groups(manager, ids);
    return groups.map(({ id, status, revision, representativeSourcePolicyId, pendingRepresentativeContentHash,
      members, history }) => {
      const representative = members.find((member) => member.sourcePolicyId === representativeSourcePolicyId);
      return { id, status, revision, representativeSourcePolicyId, pendingRepresentativeContentHash, members, history,
        representativePolicyId: pendingRepresentativeContentHash ? null : representative?.policyId ?? null };
    });
  }

  /** 종료한 그룹도 빈 구성원과 최종 이력을 반환 */
  async group(id: string, manager?: EntityManager): Promise<DuplicateGroupView> {
    if (!manager) return this.db.transaction('REPEATABLE READ', (tx) => this.group(id, tx));
    const [group] = await this.groupViews(manager, [id]);
    if (!group) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
    return group;
  }

  /** 비교 대상 밖의 기존 대표가 있어도 관리자가 현재 원문과 승인본을 함께 확인할 수 있게 조립 */
  async detail(id: string, manager?: EntityManager): Promise<DuplicateDetail> {
    if (!manager) return this.db.transaction('REPEATABLE READ', (tx) => this.detail(id, tx));
    const pair = await this.repository.pair(manager, id);
    if (!pair) throw new NotFoundException({ code: 'DUPLICATE_NOT_FOUND' });
    const ids = [pair.leftSourcePolicyId, pair.rightSourcePolicyId];
    const sides = await this.repository.sides(manager, ids);
    const groupIds = [...sides.values()].flatMap((row) => row.groupId ? [row.groupId] : []);
    const groups = await this.groupViews(manager, groupIds);
    const others = groups.filter((group) => group.representativeSourcePolicyId && !ids.includes(group.representativeSourcePolicyId));
    const snapshots = await this.repository.snapshots(manager, [...ids, ...others.map((g) => g.representativeSourcePolicyId!)]);
    const side = (sourceId: string): DuplicateSideDetail => {
      const { contentHash, latestRaw, publishedHash, publishedRaw, ...summary } = snapshots.get(sourceId)!;
      return { ...summary, latestSource: { contentHash, raw: latestRaw },
        currentPublished: summary.policyId && publishedHash && publishedRaw
          ? { id: summary.policyId, contentHash: publishedHash, raw: publishedRaw } : null,
        group: groups.find((group) => group.id === summary.groupId) ?? null };
    };
    const left = side(ids[0]);
    const right = side(ids[1]);
    return {
      ...summarize(pair, left, right, await this.repository.groupsUnderReview(manager)),
      left, right, evidence: pair.evidence, history: pair.history,
      groupRepresentatives: others.map((group) => {
        const { sourcePolicyId, contentHash, latestRaw, publishedRaw } = snapshots.get(group.representativeSourcePolicyId!)!;
        return { groupId: group.id, sourcePolicyId, contentHash, latestRaw, publishedRaw };
      }),
    };
  }
}
