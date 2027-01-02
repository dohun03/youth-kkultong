# MVP 4 Step 7 검증 리포트

- 2026-12-30 17:15 최초 검증, 2027-01-02 승인 요청 변경 후 재검증, 한국 시간
- 목표는 두 출처의 검수 후보를 같은 기준으로 검토하고 승인한 버전을 공개하는 것이다.
- Ubuntu, Node.js 24.18.0, PostgreSQL 17.11, 별도 시험 데이터베이스(DB), Docker Compose 격리 프로젝트 `youth-kkultong-step7`을 사용했다.

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| [작업 계획](../PLAN.md#step-7-출처별-내용-검수와-개별일괄-승인) | 4개 작업, 명세 인수 항목 7개의 이번 단계 범위 검증 |
| 자동 시험 | 승인 계약 수정 후 API(서버 요청 규약) 관련 1,217건, 브라우저 91건, 실제 웹 연동 12건 통과. 성능은 최초 검증에서 1건 통과 |
| DB 상태 변화 | B 승인으로 그룹 버전 2 → 3, 목록 A → B. 두 상세 주소 유지 |
| API 호출 | 같은 B의 승인 요청이 중복 확인 전 409, 대표 지정 후 200 |
| 미검증 범위 | 8절의 관리자 전체 화면과 운영 규모 종합 인수 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A["AdminReviewsController.approve 또는 batchApprove"] --> B["후보마다 runAdminWriteTransaction 시작"]
  B --> C{"5초 안에 전역 잠금 획득"}
  C -->|실패| X["개별 503 또는 일괄 해당 항목 FAILED"]
  C -->|성공| D["findReviewForUpdate 원본과 구성원 → 후보 → 공개본"]
  D --> E["getPolicyReviewConflict 두 해시와 공개 UUID 검사"]
  E --> F["reviewPairs 관계 잠금 → lockGroup 그룹 잠금"]
  F --> G{"미확인 중복 또는 원문 손상"}
  G -->|있음| H["ROLLBACK 변경 취소 및 잠금 반환"]
  E -->|충돌| H
  G -->|없음| I["saveApprovedPolicy 승인 원문과 공통 값 저장"]
  I --> J{"지정 대표와 대기 해시가 모두 일치"}
  J -->|일치| K["publishRepresentative 노출 전환과 그룹 버전 증가"]
  J -->|그 외| L["기존 목록 유지"]
  K --> M["approvePendingReview 승인 이력 기록"]
  L --> M
  M --> N["COMMIT 함께 확정하고 잠금 반환"]
  M -->|저장 실패| H
```

| 순서 | 파일과 함수 | 입력과 확인할 내용 | 검수 범위 |
|---|---|---|---|
| 0 | [개별 확인](../../../apps/web/app/admin/reviews/%5Bid%5D/review-actions.tsx)과 [일괄 확인](../../../apps/web/app/admin/reviews/review-batch-actions.tsx)의 `submit` | 공개 기준을 안내하고 승인 확정 시 두 해시 또는 후보별 ID와 두 해시 목록을 전송 | 흐름 확인 |
| 1 | [관리자 진입점](../../../apps/api/src/modules/admin/controllers/admin-reviews.controller.ts) `approve`, `batchApprove` | 개별 승인 본문이나 일괄 승인 목록을 [입력 검사](../../../packages/shared/src/admin.schema.ts)에 전달 | 흐름 확인 |
| 2 | [개별 승인](../../../apps/api/src/modules/policies/services/reviews/policy-review-approval.service.ts) `approve` | [공통 트랜잭션](../../../apps/api/src/modules/policies/services/admin-write-transaction.ts)에서 후보의 최신성, 중복 상태와 원문을 재검사 | 상세 리뷰 |
| 3 | [검수 저장소](../../../apps/api/src/modules/policies/repositories/policy-review.repository.ts) `findReviewForUpdate`, `publishRepresentative` | 구성원을 기본 키순으로 잠그고 대표 버전, 노출과 이력을 함께 반영 | 상세 리뷰 |
| 4 | [목록과 상세](../../../apps/api/src/modules/policies/services/reviews/policy-reviews-read.service.ts) `describe`, `findPendingList`, `groupPending` | [후보 검사](../../../apps/api/src/modules/policies/rules/reviews/review-snapshot.ts) 결과와 최신 중복 관계를 합쳐 필터와 정렬 적용 후 그룹별로 페이지 구성 | 상세 리뷰 |
| 5 | [일괄 처리](../../../apps/api/src/modules/policies/services/reviews/policy-reviews-batch.service.ts) `approve`, `failureResult` | 항목별 확정, 충돌, 미반영과 결과 불명을 구분 | 흐름 확인 |
| 6 | [관리자 통합 시험](../../../apps/api/test/admin/admin-duplicates.integration.spec.ts)과 [공개 저장](../../../apps/api/src/modules/policies/repositories/policy.repository.ts) | 공통 컬럼 대응과 반복 입력, 조회 결과를 3~6절에서 확인 | AI 검증 위임 |

실제 B의 해시는 `f7334077…18e41`이었다. 중복 관계를 확인하고 A를 대표로 정한 후 B를 새 대표로 지정했다. B의 원문과 대기 지문이 같아 승인 시 A를 숨기고 B를 노출했다. 별도 시험에서 승인 이력 저장을 DB가 거부하자 그룹과 노출 및 공개 저장이 모두 취소됐다.

### 핵심 학습 기술

| 개념 | 사용 이유 | 확인 위치 |
|---|---|---|
| 트랜잭션과 행 잠금 | 수집이나 대표 변경이 동시에 실행돼도 새 공개본과 목록이 함께 보이도록 보장 | 2~3번 함수의 잠금 순서와 확정 경계 |
| 후보별 요약 재사용 | 반복 정렬 비용을 줄이되 원문이나 지역표가 갱신되면 재계산 | 4번 `classify`의 PostgreSQL 행 버전 `xmin`과 지역표 비교. 중복 관계와 노출은 매번 다시 조회 |

## 2. SPEC 대비 확인

| [상세 명세](../SPEC.md) | 확인 방법과 결과 |
|---|---|
| T4-06 변경과 누락 | 정부24 변경 거절 이후 기존 상세와 UUID(고유 식별자) 보존, 출처별 누락 필터와 온통청년 재등장 시험 통과 |
| T4-07 중요도와 경고 | 별도 확인값 없이 개별·일괄 승인, 목록 조회수 제외, 삭제와 명시적 NULL, 미분류 경로, 날짜·나이·링크 경고, 손상 후보 차단 통과 |
| T4-09 대표 전환 | 미승인 B 지정과 실제 승인 전후 검색, 이전 승인본이 있는 A의 변경 승인, B와 C의 상세 유지 통과 |
| T4-10 재검수 | 미확인 관계의 승인 차단과 거절, 같은 그룹 내부 미판정 쌍의 승인, 거절·대체 후 노출 보존 통과 |
| T4-15 경쟁 | 수집과 승인·거절, 그룹 변경과 승인, 일괄 경합, 잠금 시간 초과 및 이력 저장 실패 시 취소 통과 |
| T4-18 요청 보호 | 인증, 요청 출처, 형식, 크기, 잘못된 식별자와 계약에 없는 필드, 오류 원문 보호 통과 |
| T4-19 기능 | 100건 일괄, 일부 실패, 응답 유실 후 상태 재조회와 기존 대기 목록 성능 시험 통과 |

## 3. 테스트 결과

검증용 접속 환경을 지정한 뒤 프로젝트 루트에서 실행했다. 웹 연동 시험은 `apps/web`에서 실행했다. 근거 파일의 기본 경로는 `.local/mvp4-step7/`이다.

### 승인 계약 수정 후 재검증

```bash
npm run build --workspace apps/api
npm run typecheck
npm run migration:run
node .local/mvp4-step7/rev-verify.cjs
npm run test --workspace apps/api -- 'admin-(duplicates|reviews|review-actions|batch|public-isolation|validation|missing-policies|ingestion-start)|policies/reviews|gov24-policy|policy-collection-write' --testPathIgnorePatterns=admin-review-list-performance
docker compose -p youth-kkultong-step7 build api web
docker compose -p youth-kkultong-step7 up -d --no-deps --force-recreate --wait api web
node --test --test-concurrency=1 apps/web/test/admin-review-detail.browser.mjs apps/web/test/admin-batch-reviews.browser.mjs apps/web/test/admin-accessibility.browser.mjs
```

```bash
node --test --test-concurrency=1 --test-name-pattern='실제 (approve|reject) |Step 1[45] 실제' test/admin-importance.live.mjs test/admin-recovery.live.mjs
node --test test/admin-flow.live.mjs
```

| 범위 | 결과 | 로컬 근거 파일 |
|---|---|---|
| 빌드와 타입 검사 | 서버·웹 빌드와 공용 타입 검사 통과. 수정한 자바스크립트 7개 파일의 `node --check` 구문 검사 통과 | `rev-api-build.log`, `rev-types.log`, `revision-build.log` |
| 승인과 중복 처리 | 27개 파일 1,217건 통과. 두 해시만으로 승인하고 일괄 처리에서 중복 충돌과 성공을 구분 | `rev-api.log` |
| 브라우저 | 91건 통과. 두 승인 화면의 기준 안내, 확인란 제거, 전송 항목, 키보드와 모바일 조작 검사 | `rev-browser.log` |
| 실제 웹 연동 | 개별 승인과 거절, 재수집 충돌 등 5건과 일괄 처리 및 응답 유실 복구 7건 통과 | `rev-flow.log`, `rev-live.log` |
| 대표 전환 | 4~6절은 수정된 요청으로 별도 DB에서 다시 확인한 결과 | `rev-verification.log`, `rev-evidence.json` |

### 최초 구현 당시 검증

아래는 승인 계약을 수정하기 전의 검증 기록이다. 확인값을 생략하거나 거짓으로 보내면 오류를 기대하던 단위 시험 두 건을 정리했다. 현재는 두 해시만으로 승인할 수 있는지, 개별·일괄 요청에 이전 필드를 추가하면 거부되는지 검증한다.

```bash
npm run build --workspace apps/api
npm run migration:run
npm run typecheck
npm test
npm run test --workspace apps/api -- 'admin-review-list-performance'
npm run test --workspace apps/api -- 'admin-(duplicates|reviews|review-actions|batch|public-isolation|validation|missing-policies|ingestion-start)|policies/reviews|gov24-policy|policy-collection-write' --testPathIgnorePatterns=admin-review-list-performance
node .local/mvp4-step7/verify.cjs
node --test --test-concurrency=1 apps/web/test/admin-review-detail.browser.mjs apps/web/test/admin-batch-reviews.browser.mjs apps/web/test/admin-accessibility.browser.mjs
node --test --test-name-pattern="100건 선택|처리 뒤 갱신" apps/web/test/admin-batch-reviews.browser.mjs
```

```bash
node --test test/admin-flow.live.mjs
```

| 범위 | 결과 | 로컬 근거 파일 |
|---|---|---|
| 전체 회귀 실행 | 109개 파일 중 107개 통과. 3,185건 중 3,156건 통과, 검수 잠금 순서와 대기 성능 2개 파일의 29건 실패 | `all.log` |
| 수정 후 관련 단위·통합 시험 | 27개 파일 1,219건 통과 | `final-tests.log` |
| 성능 | 5,000건, 정렬별 준비 1회 후 20회씩, 요청당 SELECT 1회 | `perf.log`, `/tmp/mvp3-step7-performance.json` |
| 화면 | 91건 중 90건 통과 후 거절 요청에 승인 필드를 기대한 시험 수정. 거절·승인 두 사례 재실행 통과 | `browser2.log`, `browser3.log` |
| 실제 웹 연동 | 승인, 거절, 재수집 충돌, 인증 만료, 목록 재시도 5건 통과 | `flow.log` |

당시 최종 타입 검사와 수정한 자바스크립트 7개 파일의 구문 검사도 통과했다. 전체 회귀 실행에서 실패한 두 파일은 모두 재실행에 포함했다. 전체 109개 파일의 두 번째 일괄 실행은 생략했다.

### AI 코드 리뷰 결과

- 수정 후 웹의 두 `submit` 함수부터 공용 요청 검사, 관리자 컨트롤러, 일괄 처리와 개별 승인 저장까지 대조했다. 별도 확인값을 받던 경로를 제거했고, 거절 사유와 후보 ID 중복 검사는 유지했다. 이전 필드명은 계약 외 입력을 400으로 거부하는 두 시험에만 남았다.
- 중복 판정, 대표 버전과 해시 대조, 공개 저장과 이력의 확정 경계는 바뀌지 않았다. 승인 요청을 처리하기 전에 최신성을 다시 검사하며 미확인 중복이 있으면 해당 후보의 승인을 중단한다. 아래는 최초 구현 당시의 검토 결과다.

- 예외 필터가 미확인 중복을 일반 충돌로 변환해 전용 오류 응답을 등록했다. 실제 409와 일괄 항목 충돌을 재검증했다.
- 기존 잠금 검증이 승인 시 추가된 관계 잠금을 반영하도록, 승인 확정 시 네 번째 잠금의 대상까지 확인했다. 경쟁 중 실패한 요청의 원본·후보·공개본 잠금도 확인했다.
- 최초 성능 시험은 180초를 초과했다. 같은 5,000건 생성 조건에서 중요도순 반복 조회 3회에 걸린 시간은 개선 전 3,880 / 3,841 / 2,461ms, 개선 후 833 / 1,423 / 1,213ms였다. DB 조회를 제외한 시간은 1,655~2,965ms에서 31~62ms로 줄었다. 준비 요청은 개선 후 2,310ms였다. 측정 근거는 `profile.log`와 `profile2.log`다.
- 원문을 보관하지 않고 최대 5,000개의 분류와 경고 수를 재사용한다. 같은 후보의 기준 원문이 변경될 때 경고가 다시 계산되는지 확인했다. 원래 시험에서 첫 페이지 ID 순서, 중요도와 전체 건수, 원문 제외를 검증했다. 95백분위 응답 시간은 중요도순 1,014ms, 오래된순 1,355ms, 최신순 1,149ms로 모두 2초 이내였다.

## 4. DB 상태 변화

```sql
SELECT external_id, duplicate_hidden, duplicate_group_id FROM source_policies ORDER BY external_id;
SELECT revision, pending_representative_content_hash IS NOT NULL AS pending FROM policy_duplicate_groups;
SELECT id, status FROM policy_reviews;
SELECT external_id, id, title FROM policies ORDER BY external_id;
```

| 단계 | 그룹 변경 번호 revision | 대표 승인 대기 pending | 목록 숨김 duplicate_hidden (A / B) | B의 검수 상태 status | 검색 노출 |
|---|---:|---|---|---|---|
| A 대표 | 1 | false | false / true | PENDING | 지원사업 A |
| B 지정 | 2 | true | false / true | PENDING | 지원사업 A |
| B 승인 | 3 | false | true / false | APPROVED | 지원사업 B |

| 외부 ID external_id | 공개 UUID id | 제목 title |
|---|---|---|
| A | 3eb77d6b-5c98-4f39-abba-c665b3acc343 | 지원사업 A |
| B | ccc0fdfc-0367-45a4-b0f5-d60f15409cf9 | 지원사업 B |

그룹 ID는 `000bb42a-6dfd-4991-acbe-d811314aa4c3`으로 유지됐다. HTTP와 별도 조회에서 확정된 결과를 대조했다. `rev-verification.log`, `rev-evidence.json`에 기록했다.

## 5. 입출력 타입과 실제 예시

[공용 계약](../../../packages/shared/src/admin.ts)에서 발췌했다.

```ts
export interface ReviewActionRequest {
  contentHash: string;
  baseContentHash: string | null;
}
export interface BatchReviewItem extends ReviewActionRequest { id: string }
export interface BatchReviewRequest { items: BatchReviewItem[] }
export interface ReviewActionResponse {
  id: string; status: 'APPROVED' | 'REJECTED';
  policyId: string | null; closedAt: string;
}
```

| 필드 | 한글 설명 | 실제 값 |
|---|---|---|
| contentHash | 변경본 내용 지문 | f7334077…18e41 |
| baseContentHash | 기존 승인본 지문 | null (신규) |
| policyId | 승인된 B의 공개 UUID | ccc0fdfc-0367-45a4-b0f5-d60f15409cf9 |

## 6. API 호출 결과

```http
POST /api/v1/admin/reviews/1ede200f-0fcc-4038-915b-d4e3423578ac/approve
Content-Type: application/json
Cookie: ****

{"contentHash":"f7334077d1e527b660d6a45e4b46a7424bc9525168aa69b933f7141d4ca18e41","baseContentHash":null}
```

중복 확인 전 409 응답

```json
{"code":"UNRESOLVED_DUPLICATES","message":"중복 여부를 먼저 확인해 주세요."}
```

동일 정책 확정과 B 대표 지정 후 200 응답

```json
{"id":"1ede200f-0fcc-4038-915b-d4e3423578ac","status":"APPROVED","policyId":"ccc0fdfc-0367-45a4-b0f5-d60f15409cf9","closedAt":"2027-01-02T08:21:35.598Z"}
```

| 검증 | 명세 기준 | 실제 응답 |
|---|---|---|
| 이전 확인 필드를 추가한 요청 | 계약 외 필드 400 | 개별·일괄 모두 400 |
| 중복 미확인 | 개별 409, 일괄 CONFLICT | 409 UNRESOLVED_DUPLICATES, 일괄 CONFLICT |
| 5초 잠금 초과 | 개별 503, 일괄 해당 항목만 실패 | 503 SERVICE_UNAVAILABLE, 일괄 FAILED 이후 다음 항목 성공 |
| 응답 유실 | 처리 결과 불명 후 현재 상태 재조회 | UNKNOWN 후 batch-status에서 APPROVED 확인 |

## 7. 화면 확인

| 화면 | 로컬 캡처 | 확인 내용 |
|---|---|---|
| 검수 상세 | `/tmp/mvp2-step31-comparison.png` | 기준본과 변경본 비교, 조회수 표시 제거 |
| 모바일 검수 | `/tmp/mvp2-step32-mobile.png` | 개별 승인 확인과 거절 조작 |
| 일괄 검수 | `/tmp/mvp3-step14-mobile-modal.png` | 390px에서 100건 선택, 공통 거절 사유, 가로 넘침 검사 |

[관리자 로그인](http://localhost:3000/admin/login)에서 확인할 수 있다. 기존 웹의 요청과 응답 검사에 새 계약을 연결했다. 최종 이미지로 웹과 서버를 재생성했다. 세 컨테이너 모두 정상이고 로그인 화면은 200, 인증 없는 검수 목록은 401이었다. 별도 미리보기 DB를 사용하며 검증용 A와 B는 증거 수집 DB에 있다.

## 8. 남은 문제와 미검증 범위

- 이전 확인 필드를 전송하는 화면에서는 승인 요청이 400으로 거부된다. 웹과 서버를 함께 갱신했고, 이전 화면을 열어둔 경우 새로고침이 필요하다.
- 이번 수정은 승인 요청과 화면에 한정해 관련 회귀 시험을 다시 실행했다. 전체 서버 시험, 성능 측정과 외부 수집을 포함하는 MVP2 백업 복원 시나리오는 재실행하지 않았다. 해당 시나리오에서 바꾼 승인 요청 형식은 격리 DB의 실제 관리자 요청으로 검증했다.
- 중복 비교와 그룹 펼치기, 상세 경고 표시를 포함한 관리자 화면 전체는 Step 8 범위다. 관계와 경고를 채운 5,000건 복합 검색의 30회 종합 측정은 후속 성능 검증 범위다.
- 실제 정부24 계정 인수와 운영 DB 적용은 별도 단계다. 이번 검증은 격리 DB와 시험 자료로 진행했다.

### 병합 전 필수 확인

| 확인 항목 | 근거 | 상태 |
|---|---|---|
| 상세 리뷰와 흐름 | 1절의 승인 검사와 대표 전환 | 사용자 확인 대기 |
| AI 리뷰와 시험 | 2~7절 | 검증 완료 |
| 계약 변경 | 승인 필수 확인값 제거, 관리자 조회수 제거, 목록 그룹화. DB 구조 변경 없음 | 사용자 확인 대기 |
| 병합 요청과 자동 검사 | `mvp4/step-07` 변경 범위와 최종 커밋 | 사용자 확인 대기 |

## 9. 추천 커밋

- 최초 구현 `feat(mvp4-step7): 출처별 검수와 중복 승인 제한 및 대표 전환 연결`
- 검수 후 수정 `fix(mvp4-step7): 청년 정책 공개 판단을 개별·일괄 승인에 포함하고 별도 확인값 제거`
