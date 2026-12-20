import { isDeepStrictEqual } from 'node:util';
import type { EntityManager } from 'typeorm';
import type { SourcePolicy } from '../entities/source-policy.entity';
import { PolicyDuplicateRelation } from '../entities/policy-duplicate-relation.entity';
import { duplicateProfileV1, referencesGov24IdV1, sharesGov24UrlV1, evaluatePairV1 } from '../rules/collection/duplicate-evidence-v1';

type Original = Pick<SourcePolicy, 'id' | 'source' | 'externalId' | 'title' | 'normalizedTitle' | 'rawJson'>;
type SourcePair = { leftId: string; rightId: string };
type ComparisonPair = SourcePair & { hasExistingRelation: boolean };
type ScoredPair = ComparisonPair & { titleScore: number };
// TypeORM의 재귀적인 부분 타입 계산이 중첩 JSONB 필드까지 반복되지 않도록 저장용 타입을 지정
type StoredRelation = Omit<PolicyDuplicateRelation, 'evidence' | 'history'> & {
  evidence: Record<string, unknown>;
  history: unknown;
};

/** 수집 전후를 비교해 중복 검사를 다시 할 원본 ID를 반환 */
export function selectChangedDuplicateSourceIds(previous: SourcePolicy[], current: SourcePolicy[]): string[] {
  const before = new Map(previous.map((policy) => [policy.id, policy]));
  const changedIds: string[] = [];

  // 원본 전체를 순회
  for (const row of current) {
    const old = before.get(row.id);
    if (old) {
      // 이전과 현재의 누락 여부가 달라졌나?
      const missingStateChanged = (old.missingCount > 0) !== (row.missingCount > 0);
      // 중복 판단에 쓰는 값이 그대로인가?
      const evidenceUnchanged = row.contentHash === old.contentHash || duplicateProfileV1(row).hash === duplicateProfileV1(old).hash;

      // 스킵: 이전과 현재의 누락 여부가 동일하고, 중복 판단에 쓰는 값이 동일한 경우
      if (!missingStateChanged && evidenceUnchanged) continue;
    }

    changedIds.push(row.id);
  }
  return changedIds;
}

/** 중복 후보 관계를 생성하고 기존 관계의 근거와 검수 상태를 갱신 */
async function savePairEvidence(manager: EntityManager, batch: (SourcePair & { evidence: ReturnType<typeof evaluatePairV1> })[]) {
  const repository = manager.getRepository<StoredRelation>(PolicyDuplicateRelation);
  // 앞에서 잠근 기존 관계와 이번 수집의 앞 묶음에서 추가한 관계를 함께 조회
  const existing = await repository.find({
    where: batch.map(({ leftId, rightId }) => ({ leftSourcePolicyId: leftId, rightSourcePolicyId: rightId })),
  });
  // 조회한 기존의 관계들을 순회하며 키 밸류 형식의 맵으로 만듦
  const existingByPair = new Map(existing.map((row) => [
    `${row.leftSourcePolicyId}:${row.rightSourcePolicyId}`, row
  ]));

  const newRelations: typeof batch = []; // 신규 후보 저장용
  let changedAt: string | undefined;

  // 이번에 판정한 쌍을 순회하며 변경된 기존 관계를 먼저 갱신
  for (const { leftId, rightId, evidence } of batch) {
    // 같은 쌍에 대한 기존 관계 행
    const old = existingByPair.get(`${leftId}:${rightId}`);
    const isCandidate = evidence.codes.length > 0;

    // 처음 발견한 후보는 검수 대기로 추가 후, 다음 관계로 스킵
    if (!old) {
      if (isCandidate) {
        newRelations.push({ leftId, rightId, evidence });
      }
      continue;
    }

    // 기존 관계와 근거가 같으면 스킵 (JSON 객체의 키 순서 상관X)
    if (isDeepStrictEqual(old.evidence, evidence)) continue;

    let decision = old.decision;
    // 별개로 판단하거나 연결을 해제했던 쌍에 새로운 근거가 생기면 검수 대기로 전환
    if (isCandidate && (decision === 'DISTINCT' || decision === 'UNLINKED')) {
      const hashChanged = old.evidence.leftHash !== evidence.leftHash || old.evidence.rightHash !== evidence.rightHash;
      const oldCodes = old.evidence.codes;
      const hasNewCode = oldCodes !== undefined
        && (!Array.isArray(oldCodes) || evidence.codes.some((code) => !oldCodes.includes(code)));
      if (hashChanged || hasNewCode) decision = 'UNDECIDED';
    }
    // 확정된 동일 쌍은 재검수 대상으로, 미확정 쌍은 현재 후보 여부에 따라 검수 상태를 설정
    const needsReview = decision === 'SAME' || (decision === 'UNDECIDED' && isCandidate);
    // 같은 트랜잭션의 변경 시각을 사용하고 여러 관계의 갱신에서도 한 번만 조회
    if (changedAt === undefined) {
      const [time] = await manager.query<{ at: string }[]>('SELECT to_jsonb(CURRENT_TIMESTAMP) AS at');
      changedAt = time.at;
    }

    // [ 기존 이력에 변경 전후의 근거와 판단을 추가하고 관계 버전을 증가 ]
    // history는 DB 제약으로 배열임을 보장
    const history = [ ...(old.history as unknown[]),
      {
        action: 'EVIDENCE_CHANGED', at: changedAt, actor: null, reason: '수집 근거 변경',
        before: { decision: old.decision, isCandidate: old.isCandidate, needsReview: old.needsReview, evidence: old.evidence },
        after: { decision, isCandidate, needsReview },
        evidence,
      }
    ];
    // 변경된 관계는 기존 관계에 갱신 진행
    const result = await repository.update(old.id, {
      evidence, history, isCandidate, decision, needsReview, revision: old.revision + 1,
    });
    if (result.affected !== 1) throw new Error('갱신할 중복 관계를 찾을 수 없습니다.');
  }

  // 신규 관계들은 한 번에 저장
  if (newRelations.length) {
    await repository.insert(newRelations.map(({ leftId, rightId, evidence }) => ({
      leftSourcePolicyId: leftId, rightSourcePolicyId: rightId,
      decision: 'UNDECIDED', isCandidate: true, needsReview: true, evidence,
    })));
  }
}

/** 정책 원본을 1,000건씩 읽고 각 원본의 비교 가능 여부를 함께 반환 */
async function readOriginalPage(manager: EntityManager, schemaName: string, lastId: string | null) {
  const schema = manager.dataSource.driver.escape(schemaName);
  // 이번 수집에서 빠져도 공개본이나 검수 대기가 남아 있으면 마지막 원문으로 비교
  const eligibility = `s.missing_count = 0
    OR EXISTS (SELECT 1 FROM ${schema}.policies p WHERE (p.source,p.external_id)=(s.source,s.external_id))
    OR EXISTS (SELECT 1 FROM ${schema}.policy_reviews r WHERE r.source_policy_id=s.id AND r.status=:pending)`;
  const query = manager.createQueryBuilder()
    .from(`${schemaName}.source_policies`, 's')
    .select('s.id', 'id').addSelect('s.source', 'source').addSelect('s.external_id', 'externalId')
    .addSelect('s.title', 'title').addSelect('s.normalized_title', 'normalizedTitle').addSelect('s.raw_json', 'rawJson')
    .addSelect(eligibility, 'eligible').setParameter('pending', 'PENDING')
    .orderBy('s.id', 'ASC').limit(1000);
  if (lastId !== null) query.where('s.id > :lastId', { lastId });
  return query.getRawMany<Original & { eligible: boolean }>();
}

/** 변경 원본과 저장된 다른 원본을 비교해 중복 후보 관계를 갱신 */
export async function refreshDuplicateRelationsV1(manager: EntityManager, changedIds?: readonly string[]) {
  if (changedIds?.length === 0) return;
  if (!manager.queryRunner?.isTransactionActive) throw new Error('중복 탐지에는 열린 트랜잭션이 필요합니다.');
  const options = manager.dataSource.options;
  const schemaName = 'schema' in options && options.schema ? options.schema : 'public';
  const schema = manager.dataSource.driver.escape(schemaName);
  const sources = `${schema}.source_policies`;

  // 관리자에게 보여 줄 지역 비교 결과에는 현행 지역 코드만 사용
  const regionRows = await manager.createQueryBuilder().from(`${schemaName}.regions`, 'region')
    .select('region.code', 'code').where('region.is_active = true').getRawMany<{ code: string }>();
  const activeRegions = new Set(regionRows.map(({ code }) => code));

  // 원본 ID로 제목, 기관, 링크 및 비교 가능 여부를 조회할 수 있도록 준비
  const profilesById = new Map<string, ReturnType<typeof duplicateProfileV1> & { eligible: boolean }>();

  // 원본을 1,000건씩 조회. 제목, 기관, 링크 등 비교에 쓸 정보를 준비
  let lastReadId: string | null = null;
  for (;;) {
    const rows = await readOriginalPage(manager, schemaName, lastReadId);
    for (const row of rows) {
      // DB 원본 ID별로 비교 정보와 비교 가능 여부를 저장
      profilesById.set(row.id, { ...duplicateProfileV1(row, activeRegions), eligible: row.eligible });
    }
    // 1000건 미만이면 조회 중단
    if (rows.length < 1000) break;
    // 마지막 id 기준으로 다시 조회 준비
    lastReadId = rows[rows.length - 1].id;
  }

  // 수집 때는 전달받은 ID에서 시작, 최초 이관에서만 전체 원본을 검사
  const idsToCheck = changedIds ?? [...profilesById.keys()];
  // 묶음 경계와 관계없이 전체 검사 대상의 기존 관계를 기본 키 순서로 한 번만 잠금
  const existingPairs = await lockExistingPairs(manager, schemaName, idsToCheck);
  // DB에서 제목 유사도 0.50 이상인 상대를 검색하도록 설정
  await manager.query('SET LOCAL pg_trgm.similarity_threshold = 0.50');

  // 제목 검색이 DB 응답 제한을 넘지 않도록 검사 대상 원본을 200건씩 처리
  for (let i = 0; i < idsToCheck.length; i += 200) {
    const idBatch = idsToCheck.slice(i, i + 200);

    // 1. 변경 원본 A와 저장된 전체 원본 B를 비교해 링크로 연결되는 쌍을 수집
    const linkPairs: SourcePair[] = [];
    for (const aId of idBatch) {
      const A = profilesById.get(aId)!;
      if (!A.eligible) continue;

      for (const [bId, B] of profilesById) {
        if (aId === bId || !B.eligible) continue;

        // 정부24 서비스 ID 참조 또는 같은 상세 URL이면 비교 쌍에 추가
        if (referencesGov24IdV1(A, B) || sharesGov24UrlV1(A, B)) {
          // UUID 순서를 고정해 A-B와 B-A를 같은 쌍으로 취급
          linkPairs.push(aId < bId
            ? { leftId: aId, rightId: bId }
            : { leftId: bId, rightId: aId });
        }
      }
    }

    // 2. DB 전체에서 제목이 같거나 비슷한 상대를 검색
    const titlePairs = await findTitlePairs(manager, sources, idBatch);

    // 3. 기존 관계도 다시 검사해 근거가 사라진 경우를 확인
    const batchIds = new Set(idBatch);

    // 4. 세 목록을 합치고 중복 쌍을 제거
    const comparisonPairs = new Map<string, ComparisonPair>();
    // 링크, 제목 쌍을 합쳐서 먼저 순회
    for (const pair of [...linkPairs, ...titlePairs]) {
      comparisonPairs.set(
        `${pair.leftId}:${pair.rightId}`,
        { ...pair, hasExistingRelation: false }
      );
    }
    // 기존 관계가 다른 목록에도 있으면 기존 관계라는 표시를 남김
    for (const pair of existingPairs) {
      if (!batchIds.has(pair.leftId) && !batchIds.has(pair.rightId)) continue;
      comparisonPairs.set(
        `${pair.leftId}:${pair.rightId}`,
        { ...pair, hasExistingRelation: true }
      );
    }
    if (comparisonPairs.size === 0) continue;

    // 5. 추려낸 후보 쌍들의 제목 유사도를 일괄 계산 (추가 근거로 계산하기 위함)
    const scoredPairs = await getTitleScores(manager, sources, [...comparisonPairs.values()]);

    // 6. 각 쌍의 중복 근거를 판정하고 관계를 최대 500쌍씩 저장
    for (let j = 0; j < scoredPairs.length; j += 500) {
      // 각 쌍들을 순회하며 아래 배열에 저장
      const evidenceBatch = [];
      for (const { leftId, rightId, titleScore, hasExistingRelation } of scoredPairs.slice(j, j + 500)) {
        const left = profilesById.get(leftId)!;
        const right = profilesById.get(rightId)!;
        const evidence = evaluatePairV1(left, right, titleScore, left.eligible && right.eligible);
        // 기존 관계는 현재 근거가 사라졌어도 검수 상태를 갱신할 수 있도록 포함
        if (hasExistingRelation || evidence.codes.length) evidenceBatch.push({ leftId, rightId, evidence });
      }
      // DB에 중복 관계들을 갱신
      if (evidenceBatch.length) await savePairEvidence(manager, evidenceBatch);
    }
  }
}

/** 검사 대상 원본과 저장된 전체 원본에서 동일·유사 제목의 비교 쌍을 조회 */
async function findTitlePairs(manager: EntityManager, sources: string, ids: string[]): Promise<SourcePair[]> {
  return manager.query(`
    WITH changed AS (SELECT id,normalized_title FROM ${sources} WHERE id=ANY($1::uuid[])),
    -- 같은 제목은 B-tree, 유사 제목은 pg_trgm의 GIN 인덱스로 검색
    title_matches AS (
      SELECT c.id AS a,s.id AS b FROM changed c JOIN ${sources} s ON s.normalized_title=c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id
      UNION ALL
      SELECT c.id,s.id FROM changed c JOIN ${sources} s ON s.normalized_title OPERATOR(public.%) c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id AND s.normalized_title<>c.normalized_title
    )
    -- 양쪽 원본의 UUID 순서를 고정해 같은 쌍이 반복되지 않도록 조회
    SELECT DISTINCT least(a,b) AS "leftId",greatest(a,b) AS "rightId" FROM title_matches
  `, [ids]);
}

/** 검사 대상 원본이 한쪽에 포함된 기존 관계를 잠그고 양쪽 원본 ID를 조회 */
async function lockExistingPairs(manager: EntityManager, schemaName: string, ids: readonly string[]): Promise<SourcePair[]> {
  return manager.createQueryBuilder()
    .from(`${schemaName}.policy_duplicate_relations`, 'relation')
    .select('relation.left_source_policy_id', 'leftId')
    .addSelect('relation.right_source_policy_id', 'rightId')
    .where('relation.left_source_policy_id = ANY(:ids) OR relation.right_source_policy_id = ANY(:ids)', { ids })
    .orderBy('relation.id', 'ASC').setLock('pessimistic_write')
    .getRawMany<SourcePair>();
}

/** 전달받은 비교 쌍의 제목 유사도를 일괄 계산 */
async function getTitleScores(manager: EntityManager, sources: string, pairs: ComparisonPair[]): Promise<ScoredPair[]> {
  // 비교 쌍의 UUID로 양쪽 원본 제목을 조회하고 기존 관계 표시도 함께 반환
  return manager.query(`
    SELECT p."leftId",p."rightId",
      public.similarity(l.normalized_title,r.normalized_title) AS "titleScore",
      p."hasExistingRelation"
    FROM jsonb_to_recordset($1::jsonb) AS p("leftId" uuid,"rightId" uuid,"hasExistingRelation" boolean)
    JOIN ${sources} l ON l.id=p."leftId"
    JOIN ${sources} r ON r.id=p."rightId"
    ORDER BY p."leftId",p."rightId"
  `, [JSON.stringify(pairs)]);
}
