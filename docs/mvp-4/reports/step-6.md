# MVP 4 Step 6 검증 리포트

- 2026-12-23 13:37 한국 시간, WSL Ubuntu, Node.js 24.18.0, PostgreSQL 17.11
- `origin/main`의 Step 5 커밋 `d1a7ed2`에서 시작했다. `mvp4/step-06` 브랜치에서 관리자 중복 판단과 공개 대표 전환을 연결했다.
- 전용 컨테이너 `youth-kkultong-mvp4-step6`의 `mvp4_step6`와 `mvp4_step6_regression`을 사용했다. 기존 데이터베이스와 예약 설정은 변경하지 않았다.

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | Step 6의 조회, 판단과 편집, 공개 연결 3개 항목을 2절에서 대조 |
| 테스트 | 파일별 최종 결과 107개 파일 3,160건 통과. 첫 회귀의 실패 1건은 수정 후 재검증 |
| DB 상태 변화 | 검증용 원본 4건에서 그룹 두 개 생성, 병합, 종료 후 소속과 숨김 모두 해제. 승인본 3건의 공개 ID 유지 |
| API 호출 | 빌드한 서버의 로그인 후 관리자와 공개 요청 51회. 별도 통합 시험에서 권한과 경합 검증 |
| 미검증 범위 | 지정 버전의 실제 내용 승인과 일괄 검수는 Step 7, 관리자 화면은 Step 8, 검색 확장은 Step 9 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A["AdminGuard 인증과 출처 확인 → 요청 검증"] --> B{"요청 종류"}
  B -->|조회| C["DuplicateReadService에서 같은 시점의 관계와 그룹 조회"]
  B -->|결정| D["runReviewTransaction 시작 → 전역 잠금 → lockMembers"]
  D --> E{"버전, 해시, 구성원과 판단이 일치하는가"}
  E -->|아니오| F["요청 거부와 롤백"]
  E -->|예| G["changePair 또는 applyMembership → 이력과 소속 저장"]
  G --> H["현재 트랜잭션에서 상세를 다시 읽고 커밋"]
  G -->|저장 오류| F
  H -->|커밋 성공| I["공개 목록은 숨김 반영, 상세는 기존 공개 ID 유지"]
```

| 순서 | 파일과 함수 | 입력과 확인할 동작 | 검수 범위 |
|---|---|---|---|
| 1 | [AdminDuplicatesController](../../../apps/api/src/modules/admin/controllers/admin-duplicates.controller.ts) `decidePair`, `decideGroup` | 경로 ID, [공용 요청 검증](../../../packages/shared/src/admin-duplicates.schema.ts), 인증한 관리자 이름 전달 | 흐름 확인 |
| 2 | [DuplicateDecisionService](../../../apps/api/src/modules/policies/services/reviews/duplicate-decision.service.ts) `decidePair`, `decideGroup` | [runReviewTransaction](../../../apps/api/src/modules/policies/services/reviews/policy-review-transaction.ts) 안에서 그룹 버전과 모순 확인, 병합할 그룹 선택, 해제할 쌍 선별 | 상세 리뷰 |
| 3 | [DuplicateDecisionRepository](../../../apps/api/src/modules/policies/repositories/duplicate-decision.repository.ts) `lockMembers`, `saveGroups`, `saveRelations` | 원본 → 대기 후보 → 승인본 → 관계 → 그룹을 각각 기본 키 순으로 잠근 후 판단과 이력 저장 | 상세 리뷰 |
| 4 | [판정 규칙](../../../apps/api/src/modules/policies/rules/reviews/duplicate-decision.ts) `changePair`, `applyMembership` 및 [노출 규칙](../../../apps/api/src/modules/policies/rules/reviews/duplicate-state.ts) `hideFromList` | 대표 해시와 승인 해시 비교, 미승인 하위 원본의 숨김, 후임과 종료 조건 | 상세 리뷰 |
| 5 | [DuplicateReadService](../../../apps/api/src/modules/policies/services/reviews/duplicate-read.service.ts) `detail`, `list` | 양쪽과 기존 대표의 원문, 그룹 상태와 미확인 우선 정렬 | 흐름 확인 |
| 6 | [PolicyRepository](../../../apps/api/src/modules/policies/repositories/policy.repository.ts) `visiblePolicies`, `findById` → [PoliciesDetailService](../../../apps/api/src/modules/policies/services/public/policies-detail.service.ts) | 승인본 목록과 별개로 상세 주소 유지, 전환 뒤 다른 대표 ID 연결 | 상세 리뷰 |
| - | [조회 저장소](../../../apps/api/src/modules/policies/repositories/duplicate-review.repository.ts), [공용 응답](../../../packages/shared/src/admin-duplicates.ts), [HTTP 통합 시험](../../../apps/api/test/admin/admin-duplicates.integration.spec.ts) | 묶음 조회, 필드 대응과 시험 준비. 3절의 결과로 검수 | AI 검증 위임 |

A와 B가 같은 그룹이고 B가 대표일 때 A–C를 열면 양쪽 상세에 A와 C가, `groupRepresentatives`에 B가 들어간다. 조회 시 C의 소속은 유지된다. 두 그룹이 있는 사례에서는 이 배열에 B와 D의 원문과 승인본이 모두 왔다. A–C의 대표로 D를 제출하자 D의 그룹으로 합쳐졌고 B의 그룹은 종료됐다. 선택된 그룹은 네 원본의 소속을 한 번에 갖는다.

### 핵심 학습 기술

| 기술 | 이유와 확인할 위치 |
|---|---|
| 트랜잭션 전역 잠금과 버전 비교 | 다른 저장이 끝날 때까지 기다린 뒤 `lockMembers`에서 현재 관계를 읽는다. 기다리는 동안 바뀐 판단과 화면 버전이 다르면 409를 반환한다. 전역 잠금은 커밋이나 롤백 때 반환한다. |
| 지연 외래 키 검사 | `saveGroups`가 새 그룹을 먼저 저장하고 원본을 연결한다. 커밋 시점에 대표가 실제 구성원인지 DB가 확인한다. |
| 승인 버전의 해시 | `applyMembership`에서 관리자가 고른 원본의 내용과 승인된 내용을 대조한다. 과거 승인본이 있어도 새 버전과 다르면 기존 노출을 유지한다. |

## 2. SPEC 대비 확인

| SPEC | 확인 내용 | 결과 |
|---|---|---|
| 2.2, 5.2, T4-09 | 그룹 합치기, 후임 필수, 해제된 두 쌍과 그룹 종료 이력 | 통과 |
| 5.2, T4-08 | [조사 표본](../../api-research/mvp4/COMPARISON-RESULT.md)의 D1 출산장려금은 지역별 별개, U1 문화예술패스는 회차 확인 대기 | 통과 |
| 5.2, T4-10 | `SAME` 재검수는 그룹 유지. 내부 미판정 쌍은 `SAME_GROUP`일 때 대기 0건, 같은 그룹에 재검수가 생기면 대기 복귀 | 통과 |
| 6.1, 7.1 | 공개 여부를 검색 전에 적용. 하위 정책만 검색어에 맞아도 목록 미노출, 상세 200 | 통과 |
| 7.2, T4-18 | 관계 필터, 상태 우선 정렬, 원문과 이력, 인증, 출처, 본문 크기와 형식 | 통과 |
| 8.1, T4-15 | 같은 원본의 동시 편입 중 하나만 반영, 잠금 5초 초과 시 503과 미반영 | 통과 |

## 3. 테스트 결과

저장소 루트에서 실행했다. `database.env`는 검증 전용 접속 설정이다. 로컬 확인 스크립트는 빈 검증 DB에 예시를 준비하므로 같은 DB에 다시 입력하지 않는다.

```bash
export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"
d="$PWD/.local/mvp4-step6"
source "$d/database.env"
export POLICY_SCHEDULE_ENABLED=false
npm run build --workspace apps/api
npm run migration:run
npm run typecheck
node_modules/.bin/tsc -p apps/api/tsconfig.json
node "$d/verify.cjs"
```

별도 회귀 DB에서 아래 명령을 실행했다.

```bash
export DATABASE_URL="${DATABASE_URL%/*}/mvp4_step6_regression"
npm run migration:run
npm test
```

검증 전용 DB로 돌아와 `apps/api`에서 관련 파일을 다시 실행했다.

```bash
source "$d/database.env"
cd apps/api
node --experimental-vm-modules ../../node_modules/jest/bin/jest.js --runInBand --runTestsByPath \
  test/admin/admin-public-isolation.integration.spec.ts test/admin/admin-duplicates.integration.spec.ts \
  test/policies/duplicates/duplicate-state.spec.ts test/policies/duplicates/duplicate-relations.integration.spec.ts \
  test/policies/public/policy-detail.integration.spec.ts test/policies/public/policy-read.integration.spec.ts
```

| 시험 | 종류 | 결과 |
|---|---|---|
| 전체 회귀 첫 실행 | 단위와 통합 | 기존 105개 파일 3,133건 중 3,132건 통과. 아래 공개 계약 1건 실패 |
| 관련 파일 최종 실행 | 단위와 통합 | 6개 파일 121건 통과. 실패했던 검사와 신규 27건 포함 |
| [중복 상태](../../../apps/api/test/policies/duplicates/duplicate-state.spec.ts) | 단위 | 16건 통과. 재검수 중인 그룹, 미승인 대표와 하위 원본 구분 |
| [중복 HTTP](../../../apps/api/test/admin/admin-duplicates.integration.spec.ts) | 통합 | 11건 통과. DB 제약으로 관계 갱신 실패를 주입했을 때 그룹 생성과 소속 변경까지 롤백. 수집 커밋을 기다리던 구버전 결정은 409 |
| 전체 타입 검사, API 빌드 | 정적 검사 | 통과 |

파일별 최종 결과는 기존 3,133건과 신규 27건을 합친 3,160건이다. 관련 시험의 중복 실행을 더하지 않았다. 실행 기록은 `.local/mvp4-step6/` 아래 `all.log`, `recheck.log`, `type-final.log`, `build.log`, `verify.log`, `verification.json`, `rate.log`에 있다.

### AI 코드 리뷰 결과

| 확인 범위 | 발견사항과 조치 | 재검증 |
|---|---|---|
| 공용 타입과 호출부 | 공개 상세 계약에 추가한 `representativePolicyId` 때문에 기존 공개 분리 시험의 완전 일치 검사가 실패했다. 독립 정책은 명시적 NULL을 요구하도록 수정했다. | 공개 분리, 상세와 저장소 시험 통과 |
| 저장과 읽기 | TypeORM이 중첩 JSON 이력 타입을 재귀로 펼쳐 첫 빌드에 실패했다. 그룹 저장용 타입만 제한했다. 묶음 갱신은 현재 연결의 스키마를 명시하고 영향 행 수를 검사한다. | 빌드, 실제 그룹 편집, 롤백 시험 통과 |
| 동시성과 권한 | 전역 잠금을 얻은 뒤 범위를 결정하고 행을 잠근다. 실제 수집 중 `pg_locks`에서 대기한 요청을 확인했다. 작업자는 인증 쿠키에서만 취한다. | 구버전 거부, 동시 편입 하나만 성공, 권한·오류 검사 통과 |
| 두 출처 | 처음에 시험용 수집 인자가 온통청년 전용 타입이라 정부24 표본의 타입 검사가 실패했다. 기존 `PolicyCollectionInput`으로 맞췄다. | 전체 타입 검사와 D1, U1 표본 통과 |

## 4. DB 상태 변화

빌드한 앱의 실제 저장 서비스를 통해 네 원본을 준비했다. B, C, D는 승인본이 있고 A는 대기 상태다. 각 결정 후 별도 DB 연결로 아래 조회를 실행했다. 상세 결과는 `verification.json`에 있다.

```sql
SELECT external_id, duplicate_group_id, duplicate_hidden FROM source_policies ORDER BY external_id;
SELECT id,status,revision,representative_source_policy_id,pending_representative_content_hash,
       history->-1->>'action' AS action FROM policy_duplicate_groups ORDER BY created_at;
SELECT l.external_id AS l,r.external_id AS r,d.decision,d.revision,d.history->-1->>'action' AS action
FROM policy_duplicate_relations d JOIN source_policies l ON l.id=d.left_source_policy_id
JOIN source_policies r ON r.id=d.right_source_policy_id ORDER BY l,r;
```

표에서 G1은 `b0788237-eb6f-4c1f-ae84-2b8ed4553fc3`, G2는 `8e7d644d-36f9-4724-9d86-7f69962f8944`다. 원본은 `external_id`로 줄여 표시했다.

| 원본 | 최초 소속과 숨김 | B 전환 후 소속과 숨김 | 종료 후 소속과 숨김 |
|---|---|---|---|
| A | NULL, false | G1, true | NULL, false |
| B | NULL, false | G1, false | NULL, false |
| C | NULL, false | G1, true | NULL, false |
| D | NULL, false | NULL, false | NULL, false |

| 그룹과 시점 | 상태 | 버전 | 대표 원본 | 대기 해시 | 마지막 작업 |
|---|---|---|---|---|---|
| G1, A 지정 | ACTIVE | 2 | A | `a01c8d36…f82b205` | CONFIRM_SAME |
| G1, 병합 직후 | CLOSED | 5 | NULL | NULL | CONFIRM_SAME |
| G2, 병합 직후 | ACTIVE | 2 | D | NULL | CONFIRM_SAME |
| G2, 마지막 해제 | CLOSED | 5 | NULL | NULL | REMOVE_MEMBER |

| 쌍과 시점 | 판단 | 버전 | 마지막 작업 |
|---|---|---|---|
| A–B, C 해제 후 | SAME | 2 | CONFIRM_SAME |
| C–A, C 해제 후 | UNLINKED | 3 | REMOVE_MEMBER |
| C–B, C 해제 후 | UNLINKED | 2 | REMOVE_MEMBER |
| C–A, 병합 직후 | SAME | 5 | CONFIRM_SAME |
| C–B, 병합 직후 | UNDECIDED | 3 | REOPEN |

공개 목록은 처음과 A 승인 대기 중 B, C, D였다. B 전환 직후 B, D → C 해제 후 B, C, D → 두 그룹 병합 후 D → 종료 후 B, C, D 순이었다. 모든 단계에서 세 승인본 상세가 200이었다. C의 공개 ID `de6f2591-fe31-40b5-b274-f6da1239c32a`는 유지됐고 대표 참조만 바뀌었다.

## 5. 입출력 타입과 실제 예시

[공용 타입](../../../packages/shared/src/admin-duplicates.ts)과 [요청 검증](../../../packages/shared/src/admin-duplicates.schema.ts)에서 발췌했다.

```ts
export type GroupDecision = z.output<typeof groupDecisionSchema>;

export interface DuplicateGroupView {
  id: string;
  status: 'ACTIVE' | 'CLOSED';
  revision: number;
  representativeSourcePolicyId: string | null;
  representativePolicyId: string | null;
  pendingRepresentativeContentHash: string | null;
  members: (DuplicateSide & { contentHash: string })[];
  history: JsonValue[];
}
```

| 필드 | 타입 | 의미 | 예시 |
|---|---|---|---|
| revision | number | 읽은 그룹 버전 | 2 → 3 |
| representativeSourcePolicyId | string 또는 null | 대표 원본 ID | B의 `f7e1cf70…` |
| representativePolicyId | string 또는 null | 전환을 마친 대표의 공개 ID | `88f41778…` |
| pendingRepresentativeContentHash | string 또는 null | 승인 기다리는 내용의 해시 | 전환 후 null |

실제 요청 본문과 응답 발췌는 다음 절에 함께 실었다.

## 6. API 호출 결과

`POST /api/v1/admin/duplicate-groups/b0788237-eb6f-4c1f-ae84-2b8ed4553fc3/decision`에 로그인 쿠키와 허용된 출처로 보낸 JSON 본문이다.

```json
{
  "action": "SET_REPRESENTATIVE",
  "reason": "사업과 모집 범위 확인",
  "revision": 2,
  "representativeSourcePolicyId": "f7e1cf70-41c6-4f7c-9bce-71f76ca61a5c",
  "representativeContentHash": "f7334077d1e527b660d6a45e4b46a7424bc9525168aa69b933f7141d4ca18e41"
}
```

200 응답에서 구성원과 이력은 생략했다.

```json
{
  "id": "b0788237-eb6f-4c1f-ae84-2b8ed4553fc3",
  "status": "ACTIVE",
  "revision": 3,
  "representativeSourcePolicyId": "f7e1cf70-41c6-4f7c-9bce-71f76ca61a5c",
  "pendingRepresentativeContentHash": null,
  "representativePolicyId": "88f41778-0674-4ebf-b636-c3465c6f2787"
}
```

같은 요청을 다시 보냈을 때의 409 응답이다.

```json
{"code":"DUPLICATE_STALE","message":"중복 관계나 그룹이 변경되었습니다. 다시 조회해 주세요."}
```

| SPEC 7.2 항목 | 실제 HTTP 결과 | 일치 |
|---|---|---|
| 미해결 모순과 오래된 판단 | 연결 해제 쌍을 포함한 병합 409 `DUPLICATE_CONFLICT`, 위 버전 충돌 409 | 예 |
| 관계 조회 | 동률 28쌍을 ID 순서로 20건과 8건으로 분리. 비활성은 명시할 때만 반환 | 예 |
| 보호 | 미인증 401, 출처 403, JSON 형식 415, 크기 초과 413, 입력 400, 누락 ID 404 | 예 |
| 호출 제한 | 별도 로컬 앱에서 로그인 200, 목록 119회 200 후 다음 요청 429 `TOO_MANY_REQUESTS`. `Cache-Control: no-store`, `Retry-After: 60` | 예 |

## 7. 화면 확인

웹 화면 변경이 없어 해당 없음.

## 8. 남은 문제와 미검증 범위

- 지정한 버전의 실제 승인과 동시에 목록 전환, 승인 차단 및 일괄 처리와 경합 검증은 Step 7에서 진행한다. 이 단계의 검증에는 기존 승인본과 새 대기본을 사용했다.
- 관리자 화면은 Step 8, 공통 필드 검색과 조회수 제거는 Step 9에서 진행한다. 운영 규모 성능 측정은 Step 13 범위다.

### 병합 전 필수 확인

| 항목 | 확인 위치 | 상태 |
|---|---|---|
| 대표 선택, 해제, 기존 승인본 유지 | 1절 상세 리뷰와 4절 상태 변화 | 사용자 확인 대기 |
| AI 리뷰, 시험과 미검증 범위 | 2~3절 및 8절 | Step 6 검증 완료 |
| 데이터 무결성과 관리자 권한 | 3절 롤백과 경쟁 시험, 6절 보호 결과 | 확인 완료. 스키마 변경 없음 |
| 병합 요청 범위와 검토 커밋, 자동 검사 | GitHub에서 `mvp4/step-06`을 `main`과 비교 | 사용자 확인 대기 |

## 9. 추천 커밋

`feat(mvp4-step6): 중복 관계 판단과 그룹 편집 및 대표 노출 연결`
