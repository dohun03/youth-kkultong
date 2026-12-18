import type { EntityManager } from 'typeorm';
import type { SourcePolicy } from '../entities/source-policy.entity';
import { duplicateProfileV1, pairEvidenceV1 } from '../rules/collection/duplicate-evidence-v1';

type Original = Pick<SourcePolicy, 'id' | 'source' | 'externalId' | 'title' | 'normalizedTitle' | 'rawJson'>;
type SourcePair = { leftId: string; rightId: string };
type Pair = SourcePair & { score: number; existing: boolean };

/** 수집 전후를 비교해 중복 검사를 다시 할 원본 ID를 반환 */
export function selectChangedDuplicateSourceIds(previous: SourcePolicy[], current: SourcePolicy[]): string[] {
  // 같은 UUID의 이전 원본을 찾아 수집 전후 비교
  const before = new Map(previous.map((policy) => [policy.id, policy]));
  const changedIds: string[] = [];

  // 해당 출처의 원본 전체를 순회하며 이번 수집에서 빠졌거나 다시 수집됐는지도 확인
  for (const row of current) {
    const old = before.get(row.id);
    if (old) {
      const missingStateChanged = (row.missingCount > 0) !== (old.missingCount > 0);
      // 전체 내용이 달라도 중복 검토에 쓰는 값이 같으면 같은 근거로 취급
      const evidenceUnchanged = row.contentHash === old.contentHash
        || duplicateProfileV1(row).hash === duplicateProfileV1(old).hash;
      if (!missingStateChanged && evidenceUnchanged) continue;
    }
    changedIds.push(row.id);
  }
  return changedIds;
}

/** 중복 후보 관계를 생성하고 기존 관계의 근거와 검수 상태를 갱신 */
async function saveEvidence(manager: EntityManager, table: string,
  batch: (SourcePair & { evidence: ReturnType<typeof pairEvidenceV1> })[]) {
  await manager.query(`
    WITH incoming AS (
      -- 최대 500쌍의 JSON 입력을 행으로 펼치고 현재 근거가 있는지 표시
      SELECT "leftId" AS left_id, "rightId" AS right_id, evidence, jsonb_array_length(evidence->'codes') > 0 AS candidate
      FROM jsonb_to_recordset($1::jsonb) AS x("leftId" uuid, "rightId" uuid, evidence jsonb)
    ), transitions AS (
      -- 기존 관계 중 근거가 바뀐 행을 선택하고, 새 근거가 생긴 별개·해제 관계는 대기로 전환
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
  const relations = `${schema}.policy_duplicate_relations`;
  // 관리자에게 보여 줄 지역 비교 결과에는 현행 지역 코드만 사용
  const regionRows = await manager.createQueryBuilder().from(`${schemaName}.regions`, 'region')
    .select('region.code', 'code').where('region.is_active = true').getRawMany<{ code: string }>();
  const activeRegions = new Set(regionRows.map(({ code }) => code));
  const profiles = new Map<string, ReturnType<typeof duplicateProfileV1>>();
  // 누락 원본도 기존 관계를 갱신하려면 비교 정보가 필요하므로 비교 자격은 별도로 기록
  const eligibleIds = new Set<string>();
  // 온통청년 링크의 서비스 ID로 정부24 원본을 조회
  const govIds = new Map<string, string>();
  // 정부24가 나중에 수집되면 서비스 ID로 기존 온통청년 원본을 조회
  const youthByGovId = new Map<string, Set<string>>();
  // 같은 정부24 상세 URL을 참조하는 원본을 조회
  const byUrl = new Map<string, Set<string>>();

  // 같은 링크를 여러 필드에 적은 원본은 한 번만 등록
  function addReference(index: Map<string, Set<string>>, key: string, id: string) {
    const ids = index.get(key) ?? new Set<string>();
    ids.add(id);
    index.set(key, ids);
  }

  // 원본을 1,000건씩 읽고 제목, 기관, 링크 등 비교에 쓸 정보를 준비
  let last: string | null = null;
  for (;;) {
    const rows = await readOriginalPage(manager, schemaName, last);
    for (const row of rows) {
      const profile = duplicateProfileV1(row, activeRegions);
      profiles.set(row.id, profile);
      if (!row.eligible) continue;
      eligibleIds.add(row.id);
      if (row.source === 'gov24') govIds.set(row.externalId, row.id);

      for (const link of profile.links) {
        addReference(byUrl, link.url, row.id);
        if (row.source === 'youthcenter') addReference(youthByGovId, link.id, row.id);
      }
    }
    if (rows.length < 1000) break;
    last = rows[rows.length - 1].id;
  }

  // 최초 이관에서만 전체 원본을 검사하고, 수집 때는 전달받은 ID에서 시작
  const ids = changedIds ?? [...profiles.keys()];
  // 현재 트랜잭션의 후보 검색 하한. 최종 출처별 임계값은 pairEvidenceV1에서 적용
  await manager.query('SET LOCAL pg_trgm.similarity_threshold = 0.50');
  // 제목 검색이 DB 응답 제한을 넘지 않도록 원본을 200건씩 처리
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);

    // 제목이 전혀 달라도 링크로 연결된 두 원본은 비교 대상에 포함
    const linkPairs: SourcePair[] = [];
    for (const id of chunk) {
      if (!eligibleIds.has(id)) continue;
      const profile = profiles.get(id)!;
      // 어느 출처가 먼저 수집됐든 온통청년 링크와 정부24 서비스 ID를 연결
      const others = new Set(profile.source === 'gov24' ? youthByGovId.get(profile.externalId) : []);
      for (const link of profile.links) {
        if (profile.source === 'youthcenter') {
          const govId = govIds.get(link.id);
          if (govId) others.add(govId);
        }
        // 같은 상세 URL을 공유하면 정부24 원본의 수집 여부와 관계없이 비교
        for (const other of byUrl.get(link.url) ?? []) others.add(other);
      }
      others.delete(id);
      for (const other of others) {
        linkPairs.push(id < other ? { leftId: id, rightId: other } : { leftId: other, rightId: id });
      }
    }

    // 제목과 링크로 찾은 쌍에 기존 관계까지 합쳐 근거가 사라진 경우도 확인
    const pairs = await findPairs(manager, sources, relations, chunk, linkPairs);
    for (let j = 0; j < pairs.length; j += 500) {
      const batch = [];
      for (const { leftId, rightId, score, existing } of pairs.slice(j, j + 500)) {
        const evidence = pairEvidenceV1(profiles.get(leftId)!, profiles.get(rightId)!, score,
          eligibleIds.has(leftId) && eligibleIds.has(rightId));
        if (existing || evidence.codes.length) batch.push({ leftId, rightId, evidence });
      }
      if (batch.length) await saveEvidence(manager, relations, batch);
    }
  }
}

/** 중복 여부를 검사할 원본 쌍과 제목 유사도를 조회 */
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
