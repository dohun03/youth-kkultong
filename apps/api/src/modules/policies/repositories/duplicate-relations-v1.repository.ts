import type { EntityManager } from 'typeorm';
import type { SourcePolicy } from '../entities/source-policy.entity';
import { duplicateProfileV1, pairEvidenceV1, policyLinkV1 } from '../rules/collection/duplicate-evidence-v1';

type Original = Pick<SourcePolicy, 'id' | 'source' | 'externalId' | 'title' | 'normalizedTitle' | 'rawJson'>;
type DetectionChanges = { ids: Set<string>; targetIds: Set<string>; urls: Set<string> };
type SourcePair = { leftId: string; rightId: string };
type Pair = SourcePair & { score: number; existing: boolean };

/** 증거가 달라진 원본과 링크의 대상 또는 고유성이 달라질 수 있는 정부24 주소를 선택 */
export function changedDuplicateInputs(previous: SourcePolicy[], current: SourcePolicy[]): DetectionChanges {
  const before = new Map(previous.map((p) => [p.id, p]));
  const changes: DetectionChanges = { ids: new Set(), targetIds: new Set(), urls: new Set() };
  for (const row of current) {
    const old = before.get(row.id);
    // 내용 해시가 바뀌어도 중복 판단에 쓰는 필드가 같으면 재검사를 생략
    const visibilityChanged = !old || (row.missingCount > 0) !== (old.missingCount > 0);
    if (!visibilityChanged && (row.contentHash === old.contentHash
      || duplicateProfileV1(row).hash === duplicateProfileV1(old).hash)) continue;
    changes.ids.add(row.id);
    if (row.source === 'gov24') {
      changes.targetIds.add(row.externalId);
      for (const original of old ? [old, row] : [row]) {
        const link = officialLink(original);
        if (link) changes.urls.add(link.url);
      }
    }
  }
  return changes;
}

/** 정부24가 자기 상세 주소로 제시한 값. 신청 주소와 구별해 같은 URL의 식별 충돌을 검사 */
function officialLink(row: Original) {
  const list = row.rawJson.serviceList;
  return list && typeof list === 'object' && !Array.isArray(list) ? policyLinkV1(list.상세조회URL) : null;
}

/** 기존 판단을 보존하면서 현재 근거를 일괄 반영. 변경된 근거와 재검수 전이는 이전 버전과 함께 기록 */
async function saveEvidence(manager: EntityManager, table: string,
  batch: (SourcePair & { evidence: ReturnType<typeof pairEvidenceV1> })[]) {
  await manager.query(`
    WITH incoming AS (
      -- 최대 500쌍의 JSON 입력을 행으로 펼치고 현재 근거가 있는지 표시
      SELECT "leftId" AS left_id, "rightId" AS right_id, evidence, jsonb_array_length(evidence->'codes') > 0 AS candidate
      FROM jsonb_to_recordset($1::jsonb) AS x("leftId" uuid, "rightId" uuid, evidence jsonb)
    ), transitions AS (
      -- 근거가 달라진 기존 쌍만 선택. 별개·해제 판단도 새 근거가 생기면 검수 대기로 전환
      SELECT i.*, r.id,
        CASE WHEN r.decision IN ('DISTINCT','UNLINKED') AND i.candidate AND (
          r.evidence->'leftHash' IS DISTINCT FROM i.evidence->'leftHash'
          OR r.evidence->'rightHash' IS DISTINCT FROM i.evidence->'rightHash'
          OR NOT ((r.evidence->'codes') @> (i.evidence->'codes'))
        ) THEN 'UNDECIDED' ELSE r.decision END AS decision
      FROM incoming i JOIN ${table} r ON (r.left_source_policy_id,r.right_source_policy_id)=(i.left_id,i.right_id)
      WHERE r.evidence IS DISTINCT FROM i.evidence
    ), updated AS (
      -- 바뀐 근거, 재검수 여부, 이전 판단 이력을 같은 행에 기록하고 버전을 증가
      UPDATE ${table} r SET evidence=t.evidence, is_candidate=t.candidate, decision=t.decision,
        needs_review=(t.decision='SAME' OR (t.decision='UNDECIDED' AND t.candidate)),
        revision=r.revision+1, updated_at=CURRENT_TIMESTAMP,
        history=r.history || jsonb_build_array(jsonb_build_object(
          'action','EVIDENCE_CHANGED','at',CURRENT_TIMESTAMP,'actor',NULL,'reason','수집 근거 변경',
          'before',jsonb_build_object('decision',r.decision,'isCandidate',r.is_candidate,'needsReview',r.needs_review,'evidence',r.evidence),
          'after',jsonb_build_object('decision',t.decision,'isCandidate',t.candidate,
                                    'needsReview',t.decision='SAME' OR (t.decision='UNDECIDED' AND t.candidate)),
          'evidence',t.evidence))
      FROM transitions t WHERE r.id=t.id
    )
    -- 처음 발견한 쌍은 대기로 생성. 기존 쌍의 근거가 같으면 갱신·삽입 모두 건너뜀
    INSERT INTO ${table} (left_source_policy_id,right_source_policy_id,decision,is_candidate,needs_review,evidence)
    SELECT left_id,right_id,'UNDECIDED',true,true,i.evidence FROM incoming i WHERE candidate
      AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE (r.left_source_policy_id,r.right_source_policy_id)=(i.left_id,i.right_id))
    ORDER BY left_id,right_id
  `, [JSON.stringify(batch)]);
}

/** 마지막으로 읽은 UUID 다음부터 원본 한 페이지와 비교 자격을 함께 조회 */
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

/** 이관과 수집이 같은 트랜잭션에서 사용하는 1판 탐지. 이관은 전체, 수집은 영향 원본에서 비교를 시작 */
export async function refreshDuplicateRelationsV1(manager: EntityManager, changes?: DetectionChanges) {
  if (changes?.ids.size === 0) return;
  if (!manager.queryRunner?.isTransactionActive) throw new Error('중복 탐지에는 열린 트랜잭션이 필요합니다.');
  const options = manager.dataSource.options;
  const schemaName = 'schema' in options && options.schema ? options.schema : 'public';
  const schema = manager.dataSource.driver.escape(schemaName);
  const sources = `${schema}.source_policies`;
  const relations = `${schema}.policy_duplicate_relations`;
  // 과거 이관과 부분 엔티티 등록 테스트에서도 같은 스키마의 실제 테이블을 조회
  const regionRows = await manager.createQueryBuilder().from(`${schemaName}.regions`, 'region')
    .select('region.code', 'code').where('region.is_active = true').getRawMany<{ code: string }>();
  const activeRegions = new Set(regionRows.map(({ code }) => code));
  const profiles = new Map<string, ReturnType<typeof duplicateProfileV1>>();
  // 다른 원본의 비교 상대가 될 수 있는 전체 집합
  const eligibleIds = new Set<string>();
  const govIds = new Map<string, string>();
  const byUrl = new Map<string, Set<string>>();
  const ambiguousUrls = new Set<string>();
  // 이번 실행에서 비교를 시작할 원본. 미변경 원본도 링크 대상이 달라지면 포함
  const affectedIds = new Set(changes?.ids);
  // 원문은 한 묶음씩 읽고 비교에 필요한 값만 유지. 미공개 대기 원본도 마지막 관측값으로 비교
  let last: string | null = null;
  for (;;) {
    const rows = await readOriginalPage(manager, schemaName, last);
    for (const row of rows) {
      const profile = duplicateProfileV1(row, activeRegions);
      profiles.set(row.id, profile);
      if (!changes || profile.links.some((l) => changes.targetIds.has(l.id) || changes.urls.has(l.url))) affectedIds.add(row.id);
      if (!row.eligible) continue;
      eligibleIds.add(row.id);
      if (row.source === 'gov24') {
        govIds.set(row.externalId, row.id);
        const claimed = officialLink(row);
        if (claimed && claimed.id !== row.externalId) ambiguousUrls.add(claimed.url);
      }
      for (const { url } of profile.links) {
        const owners = byUrl.get(url) ?? new Set<string>();
        owners.add(row.id);
        byUrl.set(url, owners);
      }
    }
    if (rows.length < 1000) break;
    last = rows[rows.length - 1].id;
  }

  // 제목이 전혀 달라도 링크 근거가 있으면 후보 질의에 포함
  const linkPairsByOwner = new Map<string, Set<string>>();
  const addLinkPair = (sourceId: string, otherId: string | undefined) => {
    if (!otherId || sourceId === otherId) return;
    // 양쪽 모두 재검사 대상이면 작은 UUID 쪽 묶음에서 한 번만 조회
    const owner = affectedIds.has(otherId) && otherId < sourceId ? otherId : sourceId;
    const others = linkPairsByOwner.get(owner) ?? new Set<string>();
    others.add(owner === sourceId ? otherId : sourceId);
    linkPairsByOwner.set(owner, others);
  };
  const targetIds = new Set(govIds.keys());
  for (const sourceId of affectedIds) {
    if (!eligibleIds.has(sourceId)) continue;
    const profile = profiles.get(sourceId)!;
    for (const link of profile.links) {
      if (profile.source === 'youthcenter') addLinkPair(sourceId, govIds.get(link.id));
      if (targetIds.has(link.id) && !ambiguousUrls.has(link.url)) {
        for (const otherId of byUrl.get(link.url) ?? []) addLinkPair(sourceId, otherId);
      }
    }
  }
  // 현재 트랜잭션의 후보 검색 하한. 최종 출처별 임계값은 pairEvidenceV1에서 적용
  await manager.query('SET LOCAL pg_trgm.similarity_threshold = 0.50');
  const ids = [...affectedIds].sort();
  // 각 질의를 기존 전용 연결의 응답 제한 안으로 나누고 결과를 바로 반영
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const linkPairs: SourcePair[] = [];
    for (const owner of chunk) {
      for (const other of linkPairsByOwner.get(owner) ?? []) {
        linkPairs.push(owner < other ? { leftId: owner, rightId: other } : { leftId: other, rightId: owner });
      }
    }
    const pairs = await findPairs(manager, sources, relations, chunk, linkPairs);
    for (let j = 0; j < pairs.length; j += 500) {
      const batch = [];
      for (const { leftId, rightId, score, existing } of pairs.slice(j, j + 500)) {
        const evidence = pairEvidenceV1(profiles.get(leftId)!, profiles.get(rightId)!, score,
          eligibleIds.has(leftId) && eligibleIds.has(rightId), targetIds, ambiguousUrls);
        if (existing || evidence.codes.length) batch.push({ leftId, rightId, evidence });
      }
      if (batch.length) await saveEvidence(manager, relations, batch);
    }
  }
}

/** 묶음별 B-tree 동일 제목, GIN 유사 제목, 링크 후보와 재평가할 기존 관계를 조회 */
async function findPairs(manager: EntityManager, sources: string, relations: string, ids: string[],
  linkPairs: SourcePair[]): Promise<Pair[]> {
  return manager.query(`
    WITH changed AS (SELECT id,normalized_title FROM ${sources} WHERE id=ANY($1::uuid[])),
    -- 이번 묶음의 원본마다 동일 제목(B-tree)과 유사 제목(GIN)에서 다른 원본을 검색
    title_hits AS (
      SELECT c.id AS a,s.id AS b FROM changed c JOIN ${sources} s ON s.normalized_title=c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id
      UNION ALL
      SELECT c.id,s.id FROM changed c JOIN ${sources} s ON s.normalized_title OPERATOR(public.%) c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id AND s.normalized_title<>c.normalized_title
    ), pairs AS (
      -- UUID 순서로 정렬해 양방향 검색 결과와 링크 근거를 한 쌍으로 합침
      SELECT least(a,b) AS a,greatest(a,b) AS b FROM title_hits
      UNION SELECT "leftId","rightId" FROM jsonb_to_recordset($2::jsonb) AS x("leftId" uuid,"rightId" uuid)
      -- 이전 후보도 읽어 이번에 근거를 잃은 관계를 비활성화
      UNION SELECT left_source_policy_id,right_source_policy_id FROM ${relations}
        WHERE left_source_policy_id=ANY($1::uuid[]) OR right_source_policy_id=ANY($1::uuid[])
    )
    -- 링크로만 찾은 쌍에도 실제 제목 점수와 기존 관계 여부를 함께 반환
    SELECT a AS "leftId",b AS "rightId",public.similarity(l.normalized_title,r.normalized_title) AS score, rel.id IS NOT NULL AS existing
    FROM pairs JOIN ${sources} l ON l.id=a JOIN ${sources} r ON r.id=b
    LEFT JOIN ${relations} rel ON (rel.left_source_policy_id,rel.right_source_policy_id)=(a,b) ORDER BY a,b
  `, [ids, JSON.stringify(linkPairs)]);
}
