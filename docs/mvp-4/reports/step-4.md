# MVP 4 Step 4 검증 리포트

2026-12-10 · PostgreSQL 17.11 · 격리 DB `mvp4_step4_final`

## 0. 한눈에 보기

| 검증 | 결과 |
|---|---|
| 전체 회귀 | API 105개 파일 3,110/3,110건 통과. 작업공간 타입 검사·API 빌드 통과 |
| 기존 원본 이관 | 원본 4,063건에서 중복 검수 대기 260쌍 생성 |
| 정부24 보관본 첫 수집 | 신규 원본·내용 검수 후보 각 10,898건, 수집 후 중복 관계 총 1,411쌍 |
| 공개와 그룹 | 공개 3,391건 전체 지문 일치, 확정 그룹 및 그룹 소속 원본 0건 |
| 판정 | 1,411쌍 모두 `UNDECIDED`, 후보·검수 필요. 자기 쌍 또는 UUID 역순 0건 |

## 1. 동작 흐름

```mermaid
flowchart TD
  S["수집 · writePolicies"] --> C["selectChangedDuplicateSources · 다시 비교할 시작점"]
  C --> R["refreshDuplicateRelationsV1 · 비교 상대와 링크 준비"]
  M["최초 이관 · up"] -->|전체 원본| R
  R --> A["selectDuplicateComparisonIds · 링크에 영향받는 원본까지 검사 대상 준비"]
  A --> P["findPairs · 가능한 쌍과 제목 점수"]
  P --> E["pairEvidenceV1 · 쌍별 근거 코드"]
  E --> W["saveEvidence · 기존 관계 갱신 또는 새 후보 생성"]
```

| 순서 | 읽을 코드 | 입력 → 처리 결과 |
|---|---|---|
| 1 | [policy-collection-write.service.ts · `writePolicies`](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L109) | 수집 결과로 원본·누락·내용 검수 후보를 저장하고, 저장 전후 원본을 중복 탐지에 전달한다. |
| 2 | [duplicate-relations-v1.repository.ts · `selectChangedDuplicateSources`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L12) | 전후 원본을 비교해 새로 추가됐거나, 중복 판단에 쓰는 내용이 바뀌었거나, 수집에서 처음 빠졌거나, 다시 수집된 원본의 `{ previous, current }` 배열을 반환한다. 신규의 previous는 NULL이다. |
| 이관 진입 | [1796943600000-seed-policy-duplicate-relations.ts · `up`](../../../apps/api/src/database/migrations/1796943600000-seed-policy-duplicate-relations.ts#L6) | 최초 이관은 변경 목록 없이 3번을 호출하므로 전체 원본에서 시작한다. |
| 3 | [duplicate-relations-v1.repository.ts · `refreshDuplicateRelationsV1`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L124) | 원본을 1,000건씩 읽고 비교 가능한 상대와 링크를 준비한다. 미변경 원본도 다른 원본의 상대가 될 수 있다. |
| 3 안에서 | [duplicate-evidence-v1.ts · `duplicateProfileV1`](../../../apps/api/src/modules/policies/rules/collection/duplicate-evidence-v1.ts#L39) | 출처별 원문에서 제목·기관·자격·기간과 증거 지문을 만들고 policyLinkV1으로 정부24 링크의 ID를 읽는다. |
| 3 안에서 | [duplicate-relations-v1.repository.ts · `selectDuplicateComparisonIds`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L34) | 변경 원본을 시작점으로 삼고 정부24 ID·이전 URL·현재 URL을 참조하는 원본을 추가한다. 링크 영향 검사는 이 단계에서 수행한다. |
| 4 | [duplicate-relations-v1.repository.ts · `findPairs`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L216) | 시작 원본 200건씩 동일·유사 제목, 링크로 찾은 상대, 재평가할 기존 관계를 합쳐 UUID 순서의 쌍과 점수를 반환한다. |
| 5 | [duplicate-evidence-v1.ts · `pairEvidenceV1`](../../../apps/api/src/modules/policies/rules/collection/duplicate-evidence-v1.ts#L78) | 두 원본과 제목 점수에 출처별 기준을 적용해 해당 쌍의 근거 코드와 비교 결과를 만든다. |
| 6 | [duplicate-relations-v1.repository.ts · `saveEvidence`](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L68) | 최대 500쌍의 근거를 받아 달라진 관계의 판단·버전·이력을 갱신하고 새 후보는 검수 대기로 저장한다. |

**국민취업지원제도 사례.** 온통청년 참고 링크의 구형 경로 끝에서 `policyLinkV1`이 서비스 ID `149200005007`을 추출했다. 비교 대상에 그 ID의 정부24 원본이 있어 두 원본을 한 쌍으로 조회했다. 제목 점수는 1.0이었다. `pairEvidenceV1`은 직접 ID 참조, 동일 제목, 유사 제목 세 근거를 반환했고 `saveEvidence`는 그 근거를 한 관계 행에 저장했다. 양쪽 원본과 관계 UUID는 5절에서 확인할 수 있다.

수집에서는 원본·내용 검수 후보·중복 관계·실행 증거를 같은 트랜잭션에서 확정한다. 커밋 직전 실패하면 함께 롤백한다. 최초 이관에서는 이관 트랜잭션이 같은 탐지 함수를 호출한다.

## 2. 명세 대비 확인

| 명세 | 시험 입력과 확인한 결과 |
|---|---|
| 2.4, T4-01 | Step 1 복원본에 후속 이관 2개를 적용했다. 기존 네 테이블의 모든 행 지문과 건수가 일치했다. |
| 5.1, T4-08 | 출처별 제목 임계값 0.50·0.70·0.80의 경계, 기관 대체값, 19자·20자 지원내용, 빈 제목과 내부 동명을 검사했다. |
| 5.1, T4-08 | 미공개 대기 원본 한 건이 누락된 뒤 정부24 ID가 새로 들어오자 세 원본의 세 쌍이 생겼다. 중복된 상세 주소로 식별 충돌을 만들면 관련 쌍에서 URL 근거가 사라졌고, 충돌 해소 후 복원됐다. 대기와 공개본이 모두 없는 누락 원본은 비활성, 재등장하면 같은 관계가 활성화됐다. |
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

`duplicate-evidence.spec.ts`는 순수 규칙을, `duplicate-relations.integration.spec.ts`는 실제 저장·검수 전이와 조사 표본을 검사한다. 401건의 저장에서는 기존 11회 조회, 현행 지역과 비교 원본 각 1회, 탐지 시작 원본 200/200/1건의 제목 조회 3회를 확인했다.

처음에는 제목 질의 하나가 전용 연결의 30초 제한을 넘었다. 실행 기록은 `FAILED/UNKNOWN`이었고 독립 연결에서 읽은 정부24 원본은 0건, 기존 관계는 260쌍이었다. 탐지 시작 원본을 200건씩 조회하고 관계를 최대 500쌍씩 저장하도록 수정했다. 최종 복원본의 첫 수집과 동일 재수집은 각각 보관본 HTTP 39회와 루트 CLI를 거쳤다.

최종 전체 회귀는 344.843초에 105개 파일 3,110건을 모두 통과했다. 실행 로그는 `.local/mvp4-step4/regression-delivery.log`에 있다.

## 4. DB 상태 변화

각 테이블의 `count(*)`와 `md5(string_agg(md5(to_jsonb(t)::text), '' ORDER BY id))`로 전체 행을 비교했다.

| 테이블 | 이관 전후 건수 | 이관 전후 동일한 지문 |
|---|---:|---|
| source_policies · 최신 원본 | 4,063 | `aa06488ab1e6d40a4cff9e76cf2a7f92` |
| policies · 공개 정책 | 3,391 | `12c6da18f8fa34cec66c2ab35a8a49a4` |
| policy_reviews · 내용 검수 | 1,716 | `fe146bdb749beb0980edd6ac96e15a2c` |
| ingestion_runs · 실행 이력 | 2 | `df32907043891f49dfe33e2e040f2f0a` |

정부24 첫 수집의 실행 ID는 `1dfd50b4-13bb-4c07-bcc8-7d80306e12c0`이다. 최종 원본은 온통청년 4,063건(누락 66건), 정부24 10,898건이다. 공개 정책의 전체 지문은 첫 수집 후에도 같았다.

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

같은 보관본을 다시 수집한 실행 `6eee5fe5-17a3-43ef-b871-931e4f22dc05`는 동일 10,898건, 검수 후보 생성·대체 각 0건을 반환했다. 재수집 전후 1,411개 관계의 전체 행 지문은 모두 `d798dc778c868e9bdaa3cca25e383dda`였다.

## 5. 실제 입출력

탐지 질의의 `Pair` 타입에서 `leftId`와 `rightId`는 UUID 순서대로 정렬한 양 끝 원본, `score`는 PostgreSQL 제목 유사도, `existing`은 기존 관계 여부다.

```ts
type SourcePair = { leftId: string; rightId: string };
type Pair = SourcePair & { score: number; existing: boolean };
```

| 표본 · 온통청년 외부 ID / 정부24 서비스 ID | 관계 UUID | 제목 점수와 근거 |
|---|---|---|
| 국민취업지원제도 `20260710005400113256 / 149200005007` | `66da5fab-9183-4ac6-b3b4-80dfa723bb6b` | 1.0 · 구형 상세 주소의 ID, 동일·유사 제목 |
| 국민내일배움카드 `20250123005400110393 / 149200000026` | `bd96b9b1-935b-4b40-bf9a-a25261b8ad09` | 1.0 · 동일·유사 제목. 고용24 홈 URL 근거 0개 |
| 출산장려금 지원 `20261007005400213924 / 325000000105` | `c97482c6-4653-4b61-a8ff-c2a32827fb76` | 1.0 · 동일·유사 제목. 기관 불일치, 대기 |
| 경기민원24 홈 공유 `20261014005400213950 / 161300000103` | 후보 없음 | 공용 주소를 공유한 병원 동행과 전세보증료 |
| 청년 문화예술패스 `20261004005400113896 / 137100000239` | `cf4b788d-5e85-495a-aa5e-7b22c2b09b38` | 1.0 · 동일·유사 제목. 충북과 중앙의 신청기간 불일치, 대기 |

국민취업지원제도의 양 끝 원본 UUID는 `2a021468-ea6b-4ed1-b15a-0924ffa39d51`, `64cf7686-0b4c-4e22-8065-8b36f7cb86bf`다. 실제 `evidence.codes`는 `["CROSS_SOURCE_ID","EXACT_TITLE","TITLE_SIMILAR"]`다. 양쪽 증거 해시, 규칙 버전, 기관·지원내용·나이·대상·지역·기간·연도/회차 비교 결과도 같은 행에 저장한다.

## 6. API와 화면

관리자·공개 API 계약과 웹 화면 변경은 해당 없음. 수집 진입점은 루트 CLI로 검증했다.

## 7. 남은 검증

최종 복원본의 정부24 첫 수집에서 저장 시도 로그부터 실행 종료 로그까지 105.25초, 동일 재수집에서는 7.90초가 걸렸다. 이 값에는 종료 처리 시간이 포함된다. Step 13에서 DB 저장과 잠금 보유 시간을 각각 측정하고 첫 저장 60초 목표를 검증한다. 출처 간 동시 저장은 Step 5, 지역·회차 표본의 관리자 판정은 Step 6·8, 정부24 실제 계정 인수는 별도 일정으로 남아 있다.

로컬 증거는 `.local/mvp4-step4/`의 `final-before.txt`, `final-after.txt`, `final-migration-count.txt`, `evidence.sql`, `evidence.txt`, `cli-final.log`, `cli-repeat.log`, `relations-before-repeat.txt`, `relations-after-repeat.txt`, `policies-import.jsonl`에 있다.

## 8. 커밋

`feat(mvp4-step4): 중복 후보 탐지와 기존 원본 이관`

## 9. 12월 14일 코드 검수 후 재검증

현행 지역 코드와 원본 페이지는 TypeORM 쿼리 빌더로 조회한다. 원본은 마지막 UUID 다음부터 1,000건씩 읽고, 같은 조회에서 공개본·대기 검수의 존재 여부로 비교 자격을 계산한다. `findPairs`는 PostgreSQL 제목 인덱스와 링크·기존 관계를 한 질의로 합친다. `saveEvidence`는 하나의 묶음에서 근거가 달라진 행의 이전 판단을 기록하고 새 쌍을 삽입한다. 두 SQL의 중간 결과마다 선택 조건과 다음 단계의 역할을 주석으로 표시했다.

| 검사 | 실행과 결과 |
|---|---|
| 원본 전체에서 새로 탐지 | PostgreSQL 17의 `mvp4_step4_final`을 별도 DB `mvp4_step4_readability`로 복제했다. 복제본의 기존 관계를 임시 테이블에 보관하고 관계를 비운 뒤 수정된 최초 이관 함수를 실행했다. |
| 수정 전후 결과 대조 | 양쪽 출처·외부 ID, 근거 전체(코드·점수·양쪽 지문·비교 결과), 판단·검수 여부, 버전·이력을 `EXCEPT ALL`로 양방향 비교했다. 재생성 1,411쌍, 이전 결과에서 사라진 행 0건, 새 결과에만 있는 행 0건이었다. |
| 동일 입력 재수집 | 루트 CLI가 정부24 보관 응답 39회를 읽고 동일 10,898건, 내용 후보 생성·대체 각 0건으로 확정했다. 실행 ID는 `bac946b1-b513-49d4-860d-db9a65103a76`이다. 재수집 전후 관계 전체 행의 지문은 모두 `e5d1cea12a3857e7fe7213985b88fa29`였다. |
| 집중 회귀 | 부분 엔티티만 등록한 이관, 묶음 조회, 누락·재등장과 근거 변경을 포함해 4개 파일 71건 통과. 401건 저장의 읽기 질의 16회 중 후보 조회는 200/200/1건의 3회였다. |
| 전체 회귀와 빌드 | API 105개 파일 3,110건 전부 통과(345.6초). 공용 패키지·API·웹 타입 검사와 API 빌드 통과. |

검증 로그는 `.local/mvp4-step4/readability/`에 있다.

## 10. 변경 원본 선택과 비교 대상 준비 분리

`selectChangedDuplicateSources`는 해당 출처의 수집 전후 원본 전체에서 중복 검사를 다시 할 원본을 고르고 `{ previous, current }` 배열을 반환한다. `previous`는 신규 원본일 때 NULL이다. 같은 원본의 이전 값과 현재 값을 묶어 예전 링크도 다음 단계에서 확인할 수 있게 했다. 작업 전에 추가돼 있던 선택 조건 설명 주석의 의미를 이 흐름에 반영했다.

`refreshDuplicateRelationsV1`이 비교용 원본을 읽은 뒤 `selectDuplicateComparisonIds`를 호출한다. 이 함수는 변경 원본의 UUID에서 시작해, 바뀐 정부24 서비스 ID와 이전·현재 상세 URL을 참조하는 원본까지 검사 대상에 추가한다. 이후 `findPairs → pairEvidenceV1 → saveEvidence` 순서로 쌍을 찾고 판정·저장한다.

| 검증 | 실행 결과 |
|---|---|
| 빌드·타입 | `npm run build --workspace apps/api`, `npm run typecheck` 통과 |
| 집중 회귀 | 저장 트랜잭션, 선택 조건, 중복 근거, 최초 이관과 401건 묶음 조회 등 5개 파일 107건 통과 |
| 전량 비교 | 전용 복제 DB `mvp4_step4_selection`에서 기존 관계와 새로 생성한 관계의 출처·외부 ID·근거·판단·버전·이력을 양방향 `EXCEPT ALL`로 대조했다. 총 1,411쌍, 누락 0건, 추가 0건이었다. |
| 루트 CLI 동일 재수집 | 정부24 보관 응답 39회, 동일 10,898건, 검수 후보 생성·대체 각 0건으로 확정했다. 실행 ID는 `23df5317-0b61-44a2-a79f-571d9f0607b8`이다. |
| 관계 전체 행 지문 | 재수집 전후 모두 `49c03d83ffe7842e304457b7c9371482`로 일치했다. |

현재 수정의 실행 증거는 `.local/mvp4-step4/source-selection/`의 `build.log`, `typecheck.log`, `focused.log`, `comparison.log`, `repeat.log`, `before-repeat.txt`, `after-repeat.txt`에 있다. 전체 API 3,110건 회귀는 9절의 이전 수정 결과이며, 이번에는 위 집중 회귀와 실제 전량 입력을 검증했다.

## 11. 기능 설명 주석 정리

함수 상단 주석은 대상과 핵심 동작을 먼저 설명하도록 정리했다. 원본 선택은 “중복 검사를 다시 할 원본을 선택”, 후보 판정은 “두 원본이 중복 후보인지 판정하고 판단 근거를 반환”, 관계 저장은 “중복 후보 관계를 생성하고 기존 관계의 근거와 검수 상태를 갱신”으로 표현했다. 호출부도 원본 선택과 관계 갱신을 각각 설명한다.

공통 기준은 `docs/CODE_CONVENTIONS.md`의 5절에 반영했다. 여러 조건을 짧은 명사로 이어 붙이는 대신 문장이나 목록으로 풀어 쓰고, 예외 설명은 핵심 기능 다음이나 해당 분기에서 다루도록 했다.

주석을 수정한 TypeScript 파일 4개의 변경 전후 실행 코드를 비교했다. TypeScript 주석과 SQL 안의 설명 주석을 제거한 변환 결과가 모두 일치했다. 공백 검사와 리포트 코드 링크도 확인했다. 실행 근거는 `.local/mvp4-step4/comment-review/check.log`에 있다.
