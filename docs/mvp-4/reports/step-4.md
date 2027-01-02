# MVP 4 Step 4 검증 리포트

2026-12-10 작성 · 2026-12-20 재검증 · PostgreSQL 17.11

## 0. 한눈에 보기

| 검증 | 결과 |
|---|---|
| ORM 저장 전환 회귀 | API 105개 파일 3,119/3,119건 통과 |
| 최종 저장 형식 집중 회귀 | 관련 5개 파일 109/109건 통과. 작업공간 타입 검사·API 빌드 통과 |
| 쌍 조회 분리 후 집중 회귀 | API 관련 5개 파일 109/109건 통과. 작업공간 타입 검사·API 빌드 통과 |
| 기존 원본 이관 | 온통청년 원본 4,063건에서 중복 검수 대기 264쌍 생성 |
| 정부24 보관본 첫 수집 | 신규 원본·내용 검수 후보 각 10,898건, 수집 후 중복 관계 총 1,411쌍 |
| 공개와 그룹 | 공개 3,391건 전체 지문 일치, 확정 그룹 및 그룹 소속 원본 0건 |
| 판정 | 1,411쌍 모두 `UNDECIDED`, 후보·검수 필요. 자기 쌍 또는 UUID 역순 0건 |

## 1. 동작 흐름

아래 읽기 순서는 Step 5에서 기존 관계를 먼저 잠그도록 바뀐 코드에 맞췄다. 검증 수치는 Step 4 당시의 기록이다.

```mermaid
flowchart TD
  S["수집 · applyPolicyChanges"] --> C["selectChangedDuplicateSourceIds · 재검사할 원본 ID"]
  C --> R["refreshDuplicateRelationsV1 · 비교 상대 찾기"]
  R -->|빈 배열| X["검사 종료"]
  M["최초 이관 · up"] -->|전체 원본| R
  R -->|검사할 원본이 있으면| O["lockExistingPairs · 기존 관계를 기본 키 순서로 잠금"]
  O --> L["변경 원본 A와 전체 원본 B의 링크 비교"]
  L --> T["findTitlePairs · 동일·유사 제목의 쌍 조회"]
  T --> P["refreshDuplicateRelationsV1 · 세 목록 합치고 중복 제거"]
  P --> Q["getTitleScores · 비교 쌍의 제목 점수 계산"]
  Q --> E["evaluatePairV1 · 쌍별 근거 코드"]
  E --> W["savePairEvidence · TypeScript 상태 판정 후 ORM 저장"]
```

| 순서 | 읽을 코드 | 입력 → 처리 결과 | 검수 범위 |
|---|---|---|---|
| 1 | [policy-collection-write.service.ts · `applyPolicyChanges`](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L101) | 수집 결과로 원본·누락·내용 검수 후보를 저장하고, 해당 출처의 저장 전후 원본을 2번에 넘긴다. | 흐름 확인 |
| 2 | [duplicate-relations-v1.repository.ts · `selectChangedDuplicateSourceIds`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L18) | 새로 들어온 원본, 중복 판단에 쓰는 값이나 누락 여부가 달라진 원본의 ID만 반환한다. | 상세 리뷰 |
| 이관 진입 | [1796943600000-seed-policy-duplicate-relations.ts · `up`](../../../apps/api/src/database/migrations/1796943600000-seed-policy-duplicate-relations.ts#L6) | 최초 이관은 변경 목록 없이 3번을 호출하므로 전체 원본에서 시작한다. | 흐름 확인 |
| 3 | [duplicate-relations-v1.repository.ts · `refreshDuplicateRelationsV1`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L133) | 수집 때 빈 배열을 받으면 종료한다. 저장된 전체 원본을 1,000건씩 읽고, 변경 원본마다 모든 비교 가능한 원본의 링크를 직접 비교해 쌍을 만든다. | 상세 리뷰 |
| 3 안에서 | [duplicate-evidence-v1.ts · `duplicateProfileV1`](../../../apps/api/src/modules/policies/rules/collection/duplicate-evidence-v1.ts#L39) | 출처별 원문에서 제목·기관·자격·기간과 증거 지문을 만들고 policyLinkV1으로 정부24 링크의 ID를 읽는다. | 흐름 확인 |
| 3 안에서 | [duplicate-evidence-v1.ts · `referencesGov24IdV1`, `sharesGov24UrlV1`](../../../apps/api/src/modules/policies/rules/collection/duplicate-evidence-v1.ts#L79) | A의 링크가 B의 정부24 서비스 ID를 참조하거나 그 반대인 경우, 또는 A와 B의 상세 URL이 같은 경우를 찾는다. | 상세 리뷰 |
| 4 | [duplicate-relations-v1.repository.ts · `lockExistingPairs`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L256) | 묶음으로 나누기 전에 검사 대상의 기존 관계 전체를 기본 키 순서로 한 번만 잠근다. | 흐름 확인 |
| 5 | [duplicate-relations-v1.repository.ts · `findTitlePairs`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L239) | 검사 원본 200건씩 DB 전체에서 동일·유사 제목의 비교 쌍을 찾는다. | 상세 리뷰 |
| 6 | [duplicate-relations-v1.repository.ts · `refreshDuplicateRelationsV1`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L133) | 링크 쌍, 제목 쌍, 기존 관계를 Map으로 합쳐 현재 묶음에서 동일 UUID 쌍을 한 번만 처리할 수 있게 한다. 기존 관계 여부도 기록한다. | 상세 리뷰 |
| 7 | [duplicate-relations-v1.repository.ts · `getTitleScores`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L267) | 합쳐진 모든 쌍의 실제 제목 유사도를 한 번에 계산한다. | 흐름 확인 |
| 8 | [duplicate-evidence-v1.ts · `evaluatePairV1`](../../../apps/api/src/modules/policies/rules/collection/duplicate-evidence-v1.ts#L92) | 두 원본과 제목 점수에 출처별 기준을 적용해 해당 쌍의 근거 코드와 비교 결과를 만든다. | 상세 리뷰 |
| 9 | [duplicate-relations-v1.repository.ts · `savePairEvidence`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L41) | 최대 500쌍의 기존 관계를 조회한다. TypeScript에서 판단·근거·검수 상태와 이력을 계산하고 ORM으로 신규 후보를 일괄 삽입하거나 바뀐 관계를 갱신한다. | 흐름 확인 |

**국민취업지원제도 사례.** 온통청년 참고 링크의 구형 경로 끝에서 `policyLinkV1`이 서비스 ID `149200005007`을 추출했다. 비교 대상에 그 ID의 정부24 원본이 있어 두 원본을 한 쌍으로 조회했다. 제목 점수는 1.0이었다. `evaluatePairV1`은 직접 ID 참조, 동일 제목, 유사 제목 세 근거를 반환했고 `savePairEvidence`는 그 근거를 한 관계 행에 저장했다. 양쪽 원본과 관계 UUID는 5절에서 확인할 수 있다.

수집에서는 원본·내용 검수 후보·중복 관계·실행 증거를 같은 트랜잭션에서 확정한다. 커밋 직전 실패하면 함께 롤백한다. 최초 이관에서는 이관 트랜잭션이 같은 탐지 함수를 호출한다.

### 핵심 학습 기술

- `pg_trgm`의 제목 검색과 실제 유사도 계산의 차이를 4번과 7번 함수에서 확인한다. URL로 연결되는 쌍에도 제목 점수가 저장된다.
- Map의 키로 두 UUID를 조합해 같은 쌍을 한 번만 처리하는 원리를 6번에서 확인한다.
- 9번의 TypeORM Repository에서 기존 관계 조회와 행 잠금, 근거 비교, 신규 묶음 삽입, 기존 관계 갱신의 역할을 확인한다.

## 2. 명세 대비 확인

| 명세 | 시험 입력과 확인한 결과 |
|---|---|
| 2.4, T4-01 | Step 1 복원본에 후속 이관 2개를 적용했다. 기존 네 테이블의 모든 행 지문과 건수가 일치했다. |
| 5.1, T4-08 | 출처별 제목 임계값 0.50·0.70·0.80의 경계, 기관 대체값, 19자·20자 지원내용, 빈 제목과 내부 동명을 검사했다. |
| 5.1, T4-08 | 같은 상세 URL을 공유한 A와 B는 정부24 수집 전부터 후보였다. C가 같은 URL을 참조해도 A–B는 그대로였다. A에서 링크를 지우자 A–B와 A–C만 비활성화됐고 B–C는 유지됐다. |
| 5.1, T4-08 | 두 출처 중 어느 쪽이 먼저 수집돼도 링크의 서비스 ID로 상대를 찾았다. 누락 원본에 대기 검수가 남으면 계속 비교했고, 대기와 공개본이 모두 없으면 관계를 비활성화했다. 재등장하면 같은 관계가 활성화됐다. |
| 5.2, T4-10 | 같은 증거의 별개·해제 판단은 유지됐다. 새 ID 참조가 생기면 이력을 남기고 대기로 돌아갔다. 확정된 동일 쌍의 자격이 바뀌면 그룹을 유지하고 재검수로 전환했다. 커밋 직전 예외를 주입했을 때 관계도 롤백됐다. |
| 5.1, T4-20 측정 준비 | 국민취업지원제도의 제목 동등 비교는 B-tree, 유사도 비교는 GIN 인덱스를 사용했다. 실제 실행 계획에서 두 질의 모두 4행을 반환했다. |

## 3. 실행과 회귀

격리 DB 접속을 `DATABASE_URL`로 지정하고 저장소 루트에서 실행했다. 보관본 재생기는 기존 `apps/api/test/fixtures/gov24-http-replay.cjs`로 정부24 요청을 로컬 HTTP 서버에 연결한다. 매회 목록·상세·조건의 1~11페이지, 빈 12페이지, 첫 페이지 재조회 응답을 사용했다.

```bash
npm run typecheck
npm run build --workspace apps/api
npm run migration:run
npm run migration:show
python3 .local/mvp4-step4/replay.py
npm test
git diff --check
```

`duplicate-evidence.spec.ts`는 순수 규칙을, `duplicate-relations.integration.spec.ts`는 실제 저장·검수 전이와 조사 표본을 검사한다. 초기 401건 저장에서는 기존 11회 조회, 현행 지역과 비교 원본 각 1회, 탐지 시작 원본 200/200/1건의 제목 및 쌍 조회 3회를 확인했다.

초기 구현에서는 제목 질의 하나가 전용 연결의 30초 제한을 넘었다. 실행 기록은 `FAILED/UNKNOWN`이었고 독립 연결에서 읽은 정부24 원본은 0건, 기존 관계는 260쌍이었다. 탐지 시작 원본을 200건씩 조회하고 관계를 최대 500쌍씩 저장하도록 수정했다. 최종 복원본의 첫 수집과 동일 재수집은 각각 보관본 HTTP 39회와 루트 CLI를 거쳤다.

12월 18일 중복 탐지와 수집 저장 관련 5개 파일 108건을 확인한 뒤 전체 회귀를 실행했다. 105개 파일 3,118건이 모두 통과했다(373.928초). 두 실행의 로그는 `.local/mvp4-step4/pair-check/`에 있다.

직접 링크 비교로 단순화한 뒤 같은 5개 파일의 108건과 작업공간 타입 검사, API 빌드가 통과했다. 전체 후보를 재생성한 결과는 아래와 같다.

### 함수와 변수 이름 정리 후 AI 코드 리뷰

변경부와 호출부를 SPEC 5.1~5.2에 대조했다. 링크 비교, 제목 검색 및 쌍 병합, 최종 근거 판정과 저장의 역할을 각각 이름과 주석으로 표현했다. 검수 규칙과 검색 조건, 관계 갱신 조건을 대조해 동일한 의미인지 확인했고 SQL 반환 컬럼명을 TypeScript 타입 및 호출부와 맞췄다. 테스트 코드의 함수명 변경 및 검증 결과 확인은 AI 검증 위임 대상으로 둔다.

관련 5개 파일 108건, 작업공간 타입 검사와 API 빌드가 통과했다. 로그는 `.local/mvp4-step4/clear-comparison-names/`에 있다. 후속 이름 축약에서도 호출부와 SQL이 동일한 의미인지 대조했으며 API 타입 검사와 같은 108건이 통과했다(`short-comparison-names/`).

### 비교 쌍 조회 분리 후 AI 코드 리뷰

제목 쌍 검색과 기존 관계 조회의 책임을 분리했다. 상위 함수에서 UUID 순서가 고정된 세 목록을 Map으로 합쳐 기존 관계 표시를 보존하고, 제목 점수 계산은 합쳐진 쌍에만 적용한다. SPEC 5.1~5.2의 후보 기준, 기존 관계 재검사, 트랜잭션과 근거 저장 조건을 대조했다.

관련 5개 파일 109건, 작업공간 타입 검사 및 API 빌드가 통과했다. 추가한 통합 테스트에서 같은 URL을 공유하고 제목 점수가 0.16666667인 두 원본의 실제 유사도가 저장됐다. 제목과 링크가 모두 일치한 쌍에는 두 근거가 함께 저장됐고 제목으로만 찾은 쌍도 포함됐다.

401건의 저장에서는 기존 원본·검수 조회 11회와 현행 지역·비교 원본 각 1회, 검사 원본 200/200/1건의 제목·기존 관계·제목 점수 조회 각 3회로 총 22회의 읽기 질의를 확인했다. 쌍별 개별 DB 조회 없이 묶음으로 실행했다. 검증 로그는 `.local/mvp4-step4/separate-pair-finding/`에 있다.

### 관계 저장을 ORM으로 변경한 후 AI 코드 리뷰

`savePairEvidence`의 기존 관계 조회는 `PolicyDuplicateRelation` 저장소의 `find`로 처리하며, 갱신할 동안 기존 행을 잠근다. JSON 근거가 같은지 비교하고 후보 여부, 재검수, 이력과 버전을 TypeScript에서 계산한다. 신규 관계는 `insert` 한 번으로 묶어 저장하고, 기존 관계 중 근거가 바뀐 행은 `update`로 갱신한다. 트랜잭션 시각은 DB에서 조회한다.

이전 SQL과 새 구현을 같은 트랜잭션의 동일한 입력으로 대조했다. 이력의 변경 후 상태에 중복 근거가 포함되던 차이를 발견해 수정했고, 네 가지 관리자 판단 상태에서 전체 행이 일치하는지 다시 검증했다. 기존 이력 보존과 마지막 변경 시각의 일치도 통합 테스트에 포함했다.

전체 API 회귀 105개 파일 3,119건이 통과했다(391.443초). 전체 회귀 진행 중 이력 형식의 차이를 수정했으며, 수정된 코드의 집중 회귀 5개 파일 109건과 타입 검사·API 빌드도 통과했다. 신규 관계는 묶음 삽입을 하고 변경 행은 각자의 근거·이력을 개별 갱신한다. 정상 API 및 이관 CLI는 기존 중복 관계 엔티티를 등록한 데이터소스를 사용한다. 사용자 검수 후 주석과 형식을 정리한 코드에서도 관련 109건 및 작업공간 타입 검사를 다시 통과했다(`final-review-commit/`).

## 4. DB 상태 변화

초기 검증 DB `mvp4_step4_final`에서 이관 전후 각 테이블의 `count(*)`와 `md5(string_agg(md5(to_jsonb(t)::text), '' ORDER BY id))`로 전체 행을 비교했다.

| 테이블 | 이관 전후 건수 | 이관 전후 동일한 지문 |
|---|---:|---|
| source_policies · 최신 원본 | 4,063 | `aa06488ab1e6d40a4cff9e76cf2a7f92` |
| policies · 공개 정책 | 3,391 | `12c6da18f8fa34cec66c2ab35a8a49a4` |
| policy_reviews · 내용 검수 | 1,716 | `fe146bdb749beb0980edd6ac96e15a2c` |
| ingestion_runs · 실행 이력 | 2 | `df32907043891f49dfe33e2e040f2f0a` |

12월 18일 같은 백업을 `mvp4_step4_pairs`에 복원했다. 온통청년 이관 시점의 후보는 260쌍에서 264쌍으로 늘었다. 같은 정부24 상세 URL을 공유한 4쌍이 이관 단계에서 잡혔다.

정부24 첫 수집의 실행 ID는 `ce5d5bed-e50d-46d8-9fcd-80ecd569c464`이다. 최종 원본은 온통청년 4,063건(누락 66건), 정부24 10,898건이다. 공개 정책의 전체 지문은 첫 수집 후에도 같았다.

| 출처 조합 | 첫 정부24 수집 후 후보 쌍 |
|---|---:|
| 온통청년 × 온통청년 | 264 |
| 온통청년 × 정부24 | 1,120 |
| 정부24 × 정부24 | 27 |

복수 근거를 각각 집계하면 `CROSS_SOURCE_ID`는 32쌍, `POLICY_URL`은 19쌍, `EXACT_TITLE`은 1,077쌍, `TITLE_SIMILAR`는 1,391쌍이다.

```sql
SELECT code, count(*)
FROM policy_duplicate_relations r
CROSS JOIN LATERAL jsonb_array_elements_text(r.evidence->'codes') code
GROUP BY code ORDER BY code;
```

초기 검증 결과와 출처·외부 ID 기준으로 대조해 1,411쌍의 근거와 검수 상태가 모두 일치했다. 같은 보관본을 다시 수집한 실행 `f2e6cf86-ba4c-4c4a-8e3d-d8884e65c6f1`는 동일 10,898건, 검수 후보 생성·대체 각 0건을 반환했다. 재수집 전후 1,411개 관계의 전체 행 지문은 모두 `d581fd38a52f8706d5cad4cdd34b6ed6`였다.

온통청년 원본 `20261123005400214892`의 참고 링크 하나를 지우고 이 원본 ID만 전달했다. 연결된 9쌍의 근거가 갱신됐고 그중 3쌍은 후보에서 빠졌다. 나머지 1,402쌍은 그대로였다. 검증 후 트랜잭션을 롤백하고 관계 전체 지문을 다시 확인했다.

격리 복제 DB `mvp4_step4_direct_links`의 전체 원본 14,961건에서 변경 ID 없이 중복 탐지 함수를 실행했다. 기존 1,411쌍을 임시 테이블에 보관한 뒤 다시 생성한 쌍의 근거, 검수 상태, 버전과 이력을 양방향 비교했으며 결과 차이는 0건이었다. 후보 재생성은 42.81초였고 검증용 변경은 롤백했다. 로그는 `.local/mvp4-step4/direct-link-compare/`에 있다.

함수·변수 이름을 정리한 뒤 같은 복제 DB에서 재생성을 다시 수행했다. 전체 원본 14,961건에서 1,411쌍이 생성됐으며 기존 근거·검수 상태·버전·이력과의 차이는 0건이었다. 재생성 소요 시간은 42.27초였고 검증용 변경은 롤백했다.

쌍 검색과 병합을 분리한 뒤 같은 복제 DB에서 전체 14,961건을 재검사했다. 관계와 근거·검수 상태·이력은 기존 1,411쌍과 모두 일치했다. 후보 재생성 시간은 42.65초(이전 동일 DB 검증 42.27초)였다. 원본 한 건의 링크를 변경한 시험에서도 해당 원본의 관계 9쌍만 갱신됐으며 다른 1,402쌍은 그대로였다. 검증용 변경은 롤백했다.

ORM 저장으로 변경한 뒤 같은 복제 DB에서 14,961개 원본의 후보를 재생성했다. 기존 1,411쌍과 근거·상태·이력 및 버전이 일치했다. 재생성 시간은 57.73초로, 전체 회귀와 함께 실행한 수치다. 이전의 단독 재생성 측정과 실행 조건이 다르다. 원본 한 건을 바꿔 기존 관계 9쌍만 갱신되는 것도 확인했다.

기존 관계에 `UNDECIDED`, `SAME`, `DISTINCT`, `UNLINKED` 네 상태를 배치한 격리 시험에서는 동일한 트랜잭션 시각에 이전 SQL 저장과 ORM 저장 결과 1,411행을 비교했다. 변경된 9쌍까지 전체 행이 일치했다. 모든 검증용 변경을 롤백했다. 이어서 원본을 바꾸지 않고 전체 비교를 다시 실행한 결과 기존 1,411행의 전체 지문 `d3cd255c69894c50fa144866d32c2676`이 그대로 유지됐다. 로그는 `.local/mvp4-step4/orm-relation-storage/`에 있다.

## 5. 실제 입출력

합친 쌍인 `ComparisonPair`의 `leftId`와 `rightId`는 UUID 순서대로 정렬한 양 끝 원본이며 `hasExistingRelation`은 기존 관계 여부다. 제목 점수를 계산하면 `ScoredPair`가 된다.

```ts
type SourcePair = { leftId: string; rightId: string };
type ComparisonPair = SourcePair & { hasExistingRelation: boolean };
type ScoredPair = ComparisonPair & { titleScore: number };
```

| 표본 · 온통청년 외부 ID / 정부24 서비스 ID | 관계 UUID | 제목 점수와 근거 |
|---|---|---|
| 국민취업지원제도 `20260710005400113256 / 149200005007` | `94eaca8a-6799-4195-897d-46a6cb22b172` | 1.0 · 구형 상세 주소의 ID, 동일·유사 제목 |
| 국민내일배움카드 `20250123005400110393 / 149200000026` | `e33f79aa-d3b2-4ac4-a464-79f9903b427d` | 1.0 · 동일·유사 제목. 고용24 홈 URL 근거 0개 |
| 출산장려금 지원 `20261007005400213924 / 325000000105` | `a253f8c4-b024-44eb-8e4f-bb8d9d3a2e4c` | 1.0 · 동일·유사 제목. 기관 불일치, 대기 |
| 경기민원24 홈 공유 `20261014005400213950 / 161300000103` | 후보 없음 | 공용 주소를 공유한 병원 동행과 전세보증료 |
| 청년 문화예술패스 `20261004005400113896 / 137100000239` | `6e8e80fe-2375-472d-9a73-06ffeb0c594a` | 1.0 · 동일·유사 제목. 충북과 중앙의 신청기간 불일치, 대기 |

국민취업지원제도의 양 끝 원본 UUID는 `2a021468-ea6b-4ed1-b15a-0924ffa39d51`, `d9b4afff-f750-4a07-a303-5eae35ef4256`다. 실제 `evidence.codes`는 `["CROSS_SOURCE_ID","EXACT_TITLE","TITLE_SIMILAR"]`다. 양쪽 증거 해시, 규칙 버전, 기관·지원내용·나이·대상·지역·기간·연도/회차 비교 결과도 같은 행에 저장한다.

## 6. API와 화면

관리자·공개 API 계약과 웹 화면 변경은 해당 없음. 수집 진입점은 루트 CLI로 검증했다.

## 7. 남은 검증

최종 복원본의 정부24 첫 수집에서 저장 시도 로그부터 실행 종료 로그까지 105.20초, 동일 재수집에서는 7.67초가 걸렸다. 이 값에는 종료 처리 시간이 포함된다. Step 23에서 DB 저장과 잠금 보유 시간을 각각 측정하고 첫 저장 60초 목표를 검증한다. 출처 간 동시 저장은 Step 5, 지역·회차 표본의 관리자 판정은 Step 6·11, 정부24 실제 계정 인수는 별도 일정으로 남아 있다.

초기 이관 증거는 `.local/mvp4-step4/`에, 12월 18일 이관·보관본 재생·관계 대조·단일 원본 변경 결과는 같은 경로의 `pair-check/`에 있다.

**병합 전 확인** 1절의 3·4·6·8·9번에서 링크 비교, 제목 검색, 쌍 병합, 최종 판정 및 저장 상태 전이를 확인한다. 단순 조회와 점수 계산, 테스트의 세부 구현 검증은 AI에게 위임할 수 있다. AI 리뷰와 관련 테스트, 전체 관계 대조 결과는 3~4절에 있다. 최종 병합 전 PR의 변경 범위와 검증 결과를 대조한다.

## 8. 커밋

`feat(mvp4-step4): 중복 후보 탐지와 기존 원본 이관`

## 9. 12월 14일 코드 검수 후 재검증

현행 지역 코드와 원본 페이지는 TypeORM 쿼리 빌더로 조회한다. 원본은 마지막 UUID 다음부터 1,000건씩 읽고, 같은 조회에서 공개본·대기 검수의 존재 여부로 비교 자격을 계산한다. 당시에는 PostgreSQL 제목 인덱스와 링크·기존 관계를 한 질의에서 합치고, 관계 갱신과 삽입도 SQL 묶음에서 수행했다. 두 SQL의 중간 결과마다 선택 조건과 다음 단계의 역할을 주석으로 표시했다.

| 검사 | 실행과 결과 |
|---|---|
| 원본 전체에서 새로 탐지 | PostgreSQL 17의 `mvp4_step4_final`을 별도 DB `mvp4_step4_readability`로 복제했다. 복제본의 기존 관계를 임시 테이블에 보관하고 관계를 비운 뒤 수정된 최초 이관 함수를 실행했다. |
| 수정 전후 결과 대조 | 양쪽 출처·외부 ID, 근거 전체(코드·점수·양쪽 지문·비교 결과), 판단·검수 여부, 버전·이력을 `EXCEPT ALL`로 양방향 비교했다. 재생성 1,411쌍, 이전 결과에서 사라진 행 0건, 새 결과에만 있는 행 0건이었다. |
| 동일 입력 재수집 | 루트 CLI가 정부24 보관 응답 39회를 읽고 동일 10,898건, 내용 후보 생성·대체 각 0건으로 확정했다. 실행 ID는 `bac946b1-b513-49d4-860d-db9a65103a76`이다. 재수집 전후 관계 전체 행의 지문은 모두 `e5d1cea12a3857e7fe7213985b88fa29`였다. |
| 집중 회귀 | 부분 엔티티만 등록한 이관, 묶음 조회, 누락·재등장과 근거 변경을 포함해 4개 파일 71건 통과. 401건 저장의 읽기 질의 16회 중 후보 조회는 200/200/1건의 3회였다. |
| 전체 회귀와 빌드 | API 105개 파일 3,110건 전부 통과(345.6초). 공용 패키지·API·웹 타입 검사와 API 빌드 통과. |

검증 로그는 `.local/mvp4-step4/readability/`에 있다.

## 10. 변경 원본 선택 검증

| 검증 | 실행 결과 |
|---|---|
| 빌드·타입 | `npm run build --workspace apps/api`, `npm run typecheck` 통과 |
| 집중 회귀 | 저장 트랜잭션, 선택 조건, 중복 근거, 최초 이관과 401건 묶음 조회 등 5개 파일 107건 통과 |
| 전량 비교 | 전용 복제 DB `mvp4_step4_selection`에서 기존 관계와 새로 생성한 관계의 출처·외부 ID·근거·판단·버전·이력을 양방향 `EXCEPT ALL`로 대조했다. 총 1,411쌍, 누락 0건, 추가 0건이었다. |
| 루트 CLI 동일 재수집 | 정부24 보관 응답 39회, 동일 10,898건, 검수 후보 생성·대체 각 0건으로 확정했다. 실행 ID는 `23df5317-0b61-44a2-a79f-571d9f0607b8`이다. |
| 관계 전체 행 지문 | 재수집 전후 모두 `49c03d83ffe7842e304457b7c9371482`로 일치했다. |

당시 실행 증거는 `.local/mvp4-step4/source-selection/`의 `build.log`, `typecheck.log`, `focused.log`, `comparison.log`, `repeat.log`, `before-repeat.txt`, `after-repeat.txt`에 있다. 이 단계에서는 집중 회귀와 실제 전량 입력을 검증했다.

## 11. 기능 설명 주석 정리

함수 상단 주석은 대상과 핵심 동작을 먼저 설명하도록 정리했다. 호출부에서는 중복 검사를 다시 할 원본 ID를 넘기는 이유를 설명한다.

공통 기준은 `docs/CODE_CONVENTIONS.md`의 5절에 반영했다. 여러 조건을 짧은 명사로 이어 붙이는 대신 문장이나 목록으로 풀어 쓰고, 예외 설명은 핵심 기능 다음이나 해당 분기에서 다루도록 했다.

주석을 수정한 TypeScript 파일 4개의 변경 전후 실행 코드를 비교했다. TypeScript 주석과 SQL 안의 설명 주석을 제거한 변환 결과가 모두 일치했다. 공백 검사와 리포트 코드 링크도 확인했다. 실행 근거는 `.local/mvp4-step4/comment-review/check.log`에 있다.
