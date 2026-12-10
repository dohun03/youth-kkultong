import type { EntityManager } from 'typeorm';
import type { SourcePolicy } from '../entities/source-policy.entity';
import { duplicateProfileV1, pairEvidenceV1, policyLinkV1 } from '../rules/collection/duplicate-evidence-v1';

type Original = Pick<SourcePolicy, 'id' | 'source' | 'externalId' | 'title' | 'normalizedTitle' | 'rawJson'>;
type DetectionChanges = { ids: Set<string>; targetIds: Set<string>; urls: Set<string> };
type Pair = { a: string; b: string; score: number; existing: boolean };

/** 증거가 달라진 원본과 링크의 대상 또는 고유성이 달라질 수 있는 정부24 주소를 선택 */
export function changedDuplicateInputs(previous: SourcePolicy[], current: SourcePolicy[]): DetectionChanges {
  const before = new Map(previous.map((p) => [p.id, p]));
  const changes: DetectionChanges = { ids: new Set(), targetIds: new Set(), urls: new Set() };
  for (const row of current) {
    const old = before.get(row.id);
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
  batch: { a: string; b: string; evidence: ReturnType<typeof pairEvidenceV1> }[]) {
  await manager.query(`
    WITH incoming AS (
      SELECT *, jsonb_array_length(evidence->'codes') > 0 AS candidate
      FROM jsonb_to_recordset($1::jsonb) AS x(a uuid, b uuid, evidence jsonb)
    ), transitions AS (
      SELECT i.*, r.id,
        CASE WHEN r.decision IN ('DISTINCT','UNLINKED') AND i.candidate AND (
          r.evidence->'leftHash' IS DISTINCT FROM i.evidence->'leftHash'
          OR r.evidence->'rightHash' IS DISTINCT FROM i.evidence->'rightHash'
          OR NOT ((r.evidence->'codes') @> (i.evidence->'codes'))
        ) THEN 'UNDECIDED' ELSE r.decision END AS decision
      FROM incoming i JOIN ${table} r ON (r.left_source_policy_id,r.right_source_policy_id)=(i.a,i.b)
      WHERE r.evidence IS DISTINCT FROM i.evidence
    ), updated AS (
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
    INSERT INTO ${table} (left_source_policy_id,right_source_policy_id,decision,is_candidate,needs_review,evidence)
    SELECT a,b,'UNDECIDED',true,true,i.evidence FROM incoming i WHERE candidate
      AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE (r.left_source_policy_id,r.right_source_policy_id)=(i.a,i.b))
    ORDER BY a,b
  `, [JSON.stringify(batch)]);
}

/** 이관과 수집이 같은 트랜잭션에서 사용하는 1판 탐지. 이관은 전체, 수집은 영향 원본에서 비교를 시작 */
export async function refreshDuplicateRelationsV1(manager: EntityManager, changes?: DetectionChanges) {
  if (changes?.ids.size === 0) return;
  if (!manager.queryRunner?.isTransactionActive) throw new Error('중복 탐지에는 열린 트랜잭션이 필요합니다.');
  const options = manager.dataSource.options;
  const schema = manager.dataSource.driver.escape('schema' in options && options.schema ? options.schema : 'public');
  const sources = `${schema}.source_policies`;
  const relations = `${schema}.policy_duplicate_relations`;
  const regionRows: { code: string }[] = await manager.query(`SELECT code FROM ${schema}.regions WHERE is_active`);
  const activeRegions = new Set(regionRows.map(({ code }) => code));
  const profiles = new Map<string, ReturnType<typeof duplicateProfileV1>>();
  const eligible = new Set<string>();
  const govIds = new Map<string, string>();
  const byUrl = new Map<string, Set<string>>();
  const ambiguousUrls = new Set<string>();
  const affected = new Set(changes?.ids);
  // 원문은 한 묶음씩 읽고 비교에 필요한 값만 유지. 미공개 대기 원본도 마지막 관측값으로 비교
  let last: string | null = null;
  for (;;) {
    const rows: (Original & { eligible: boolean })[] = await manager.query(`
      SELECT s.id,s.source,s.external_id AS "externalId",s.title,s.normalized_title AS "normalizedTitle",s.raw_json AS "rawJson",
        (s.missing_count=0 OR EXISTS (SELECT 1 FROM ${schema}.policies p WHERE (p.source,p.external_id)=(s.source,s.external_id))
          OR EXISTS (SELECT 1 FROM ${schema}.policy_reviews r WHERE r.source_policy_id=s.id AND r.status='PENDING')) AS eligible
      FROM ${sources} s WHERE ($1::uuid IS NULL OR s.id > $1) ORDER BY s.id LIMIT 1000`, [last]);
    for (const row of rows) {
      const profile = duplicateProfileV1(row, activeRegions);
      profiles.set(row.id, profile);
      if (!changes || profile.links.some((l) => changes.targetIds.has(l.id) || changes.urls.has(l.url))) affected.add(row.id);
      if (!row.eligible) continue;
      eligible.add(row.id);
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
  const strong = new Map<string, { a: string; b: string }>();
  const addPair = (a: string, b: string | undefined) => {
    if (!b || a === b) return;
    const pair = a < b ? { a, b } : { a: b, b: a };
    strong.set(pair.a + pair.b, pair);
  };
  const targetIds = new Set(govIds.keys());
  for (const id of affected) {
    if (!eligible.has(id)) continue;
    const p = profiles.get(id)!;
    for (const link of p.links) {
      if (p.source === 'youthcenter') addPair(id, govIds.get(link.id));
      if (targetIds.has(link.id) && !ambiguousUrls.has(link.url)) {
        for (const other of byUrl.get(link.url) ?? []) addPair(id, other);
      }
    }
  }
  await manager.query('SET LOCAL pg_trgm.similarity_threshold = 0.50');
  const ids = [...affected].sort();
  const linkPairs = new Map<string, { a: string; b: string }[]>();
  for (const pair of strong.values()) {
    const owner = affected.has(pair.a) ? pair.a : pair.b;
    const bucket = linkPairs.get(owner) ?? [];
    bucket.push(pair);
    linkPairs.set(owner, bucket);
  }
  // 각 질의를 기존 전용 연결의 응답 제한 안으로 나누고 결과를 바로 반영
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const pairs = await findPairs(manager, sources, relations, chunk, chunk.flatMap((id) => linkPairs.get(id) ?? []));
    for (let j = 0; j < pairs.length; j += 500) {
      const batch = [];
      for (const { a, b, score, existing } of pairs.slice(j, j + 500)) {
        const evidence = pairEvidenceV1(profiles.get(a)!, profiles.get(b)!, score,
          eligible.has(a) && eligible.has(b), targetIds, ambiguousUrls);
        if (existing || evidence.codes.length) batch.push({ a, b, evidence });
      }
      if (batch.length) await saveEvidence(manager, relations, batch);
    }
  }
}

/** 묶음별 B-tree 동일 제목, GIN 유사 제목, 링크 후보와 재평가할 기존 관계를 조회 */
async function findPairs(manager: EntityManager, sources: string, relations: string, ids: string[],
  strong: { a: string; b: string }[]): Promise<Pair[]> {
  return manager.query(`
    WITH changed AS (SELECT id,normalized_title FROM ${sources} WHERE id=ANY($1::uuid[])),
    title_hits AS (
      SELECT c.id AS a,s.id AS b FROM changed c JOIN ${sources} s ON s.normalized_title=c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id
      UNION ALL
      SELECT c.id,s.id FROM changed c JOIN ${sources} s ON s.normalized_title OPERATOR(public.%) c.normalized_title
        WHERE s.normalized_title<>'' AND s.id<>c.id AND s.normalized_title<>c.normalized_title
    ), pairs AS (
      SELECT least(a,b) AS a,greatest(a,b) AS b FROM title_hits
      UNION SELECT a,b FROM jsonb_to_recordset($2::jsonb) AS x(a uuid,b uuid)
      UNION SELECT left_source_policy_id,right_source_policy_id FROM ${relations}
        WHERE left_source_policy_id=ANY($1::uuid[]) OR right_source_policy_id=ANY($1::uuid[])
    )
    SELECT a,b,public.similarity(l.normalized_title,r.normalized_title) AS score, rel.id IS NOT NULL AS existing
    FROM pairs JOIN ${sources} l ON l.id=a JOIN ${sources} r ON r.id=b
    LEFT JOIN ${relations} rel ON (rel.left_source_policy_id,rel.right_source_policy_id)=(a,b) ORDER BY a,b
  `, [ids, JSON.stringify(strong)]);
}
