# MVP4 Step 5 검증 리포트

- 2026-12-20 12:31 KST 검증 기준
- [Step 5 계획](../PLAN.md#step-5-출처별-병렬-수집과-저장-직렬화-실행-복구-검증)과 [실행 및 복구 명세](../SPEC.md#81-공통-실행과-잠금)
- WSL Ubuntu, Node.js 24.18.0, npm 11.16.0, PostgreSQL 17.11. `origin/main`의 Step 4 커밋 `39261d0`에서 시작했다.

## 0. 한눈에 보기

아래 표는 Step 5 최초 구현 기준이다. 이후 변경은 [현재 코드 읽는 순서](#1-동작-흐름)와 [전체 리팩토링 검증](#전체-리팩토링-검증)에 정리했다.

**온통청년과 정부24의 외부 호출은 겹쳤고 저장은 순서대로 끝났다.** 정부24는 온통청년이 확정한 원본을 읽어 중복 검수 대기 한 쌍을 만들었다. 정부24를 저장 직후 강제 종료한 별도 시험에서는 재시작 후에도 집계가 유지됐다.

| 항목 | 결과 |
|---|---|
| Step 5 완료 조건 | 3개 작업 항목 모두 확인. T4-15는 현재 승인과 거절의 공통 잠금 범위 |
| 회귀 검증 | API 전체 105개 파일 3,126건 통과. 최종 수정 후 관련 파일을 별도 재검증했다. |
| 실제 진입점 | Next.js 프록시, NestJS API, 명령줄(CLI), 기존 예약을 거친 27건 통과 |
| DB 변화 | 첫 두 실행에서 원본 3건, 검수 대기 3건, 중복 관계 1건, 공개 0건. 스키마 변경 없음 |
| 미검증 | 실제 계정 호출, 새 DB 예약, 관리자 관계 결정, 운영 규모 성능은 8절에 구분 |

## 1. 동작 흐름

**[executeRun](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L163)에서 수집을 마친 뒤 [savePolicies](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L208) → [runCollectionTransaction](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L67) → [applyPolicyChanges](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L101) 순서로 읽는다.** 저장 단계에서는 출처 잠금 확인, 트랜잭션 관리, 실제 데이터 변경을 차례로 확인한다. 이후 아래 표에서 요청 한 건을 따라간다.

예를 들어 온통청년에서 정책 A를 처음 받으면 원본을 저장하고 검수 후보를 만든다. 관리자가 승인하기 전에는 공개되지 않는다. 다음 수집에서 A가 빠지면 누락 횟수는 증가한다. A는 새 검수 후보를 만드는 목록에서 빠지지만 중복 검사에는 출처 전체의 수집 전후 상태를 전달한다.

```mermaid
flowchart TD
  A["웹 startWebRun 또는 CLI·예약 importPolicies"] --> B{"acceptRun에서 출처 잠금 확보"}
  B -->|기존 요청 또는 경쟁| C["기존 실행 반환 또는 추가 접수 중단"]
  B -->|신규 접수| D["executeRun → fetchPolicies → transformPolicies"]
  D --> E{"savePolicies에서 소유 세션 재확인"}
  E -->|소유권 상실| F["저장 중단 후 종료 기록"]
  E -->|유지| G["runCollectionTransaction에서 READ COMMITTED 시작"]
  G --> H["acquirePolicyWriteLock 전역 잠금"]
  H --> I["원본과 누락 → 검수 후보와 공개 기준본 → 중복 관계"]
  I --> J["saveCommittedResult → COMMIT"]
  H -->|시간 초과| K["ROLLBACK 후 DATABASE/BUSY"]
  I -->|실패| L["ROLLBACK 확인"]
  L -->|최초 40P01 또는 40001| G
  L -->|그 외| F
  J --> M["finishTransaction에서 별도 연결로 실행 증거 확인"]
  K --> M
  F --> M
  M --> N["실행 행을 잠근 상태에서 출처 잠금 해제 후 종료 상태 확정"]
```

| 순서 | 파일과 함수 | 입력과 확인 지점 | 검수 범위 |
|---|---|---|---|
| 1. 진입 | [start](../../../apps/api/src/modules/admin/controllers/admin-ingestion.controller.ts#L22) → [startWebRun](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L45) | 웹은 접수 후 202를 먼저 반환한다. [명령줄](../../../apps/api/src/cli/import-policies.ts#L9)과 [기존 예약](../../../apps/api/src/modules/ingestion/services/policy-schedule.service.ts#L34)은 [importPolicies](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L72)에서 종료까지 기다린다. | 흐름 확인 |
| 2. 접수 | [acceptRun](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L86) → [tryLock](../../../apps/api/src/modules/ingestion/connection/ingestion-connection.ts#L134) → [recoverWhileLocked](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L168) → [createAccepted](../../../apps/api/src/modules/ingestion/repositories/ingestion-run.repository.ts#L30) | 같은 출처와 요청 ID의 재전송은 기존 실행을 반환한다. 다른 요청이 같은 출처를 선점하면 새로 접수하지 않는다. 잠금을 얻은 세션에서 이전 실행을 정리한다. | 상세 리뷰 |
| 3. 외부 호출 | [executeRun](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L163) → [fetchPolicies](../../../apps/api/src/modules/ingestion/services/policy-collector.service.ts#L29) → [transformPolicies](../../../apps/api/src/modules/ingestion/services/policy-collector.service.ts#L39) | 출처별 전체 검증이 끝나야 변환을 시작한다. 온통청년은 지역표를 한 번 읽는다. 두 출처의 요청과 재시도는 [출처별 검증](#수집과-변환-리팩토링-재검증)에서 확인한다. | 흐름 확인 |
| 4. 저장 준비 | [savePolicies](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L208) → [getOwner](../../../apps/api/src/modules/ingestion/connection/ingestion-lock.service.ts#L24) → [markCommitUnknown](../../../apps/api/src/modules/ingestion/repositories/ingestion-run.repository.ts#L147) | 수집을 시작한 연결이 여전히 해당 출처의 잠금을 갖고 있는지 확인한다. 잠금을 잃었다면 다른 실행의 결과를 덮어쓰지 않도록 저장을 중단한다. 같은 시각으로 저장을 재시도하도록 수집 시각을 한 번 정한다. | 상세 리뷰 |
| 5. 저장 시작 | [runCollectionTransaction](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L67) → [acquirePolicyWriteLock](../../../apps/api/src/modules/policies/repositories/policy-write-lock.ts#L15) | 접수 연결에서 저장 트랜잭션을 열고 행을 읽기 전에 전역 잠금을 획득한다. 저장 시도 로그 실패는 진단에만 남긴다. | 상세 리뷰 |
| 6. 원본 | [applyPolicyChanges](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L101) → [classifyPolicyCollection](../../../apps/api/src/modules/policies/rules/collection/policy-collection.ts#L23) | 이전 원본과 비교해 신규·변경·동일·누락을 정한다. [upsertCollectedPolicies](../../../apps/api/src/modules/policies/repositories/source-policy.repository.ts#L68)와 [updateMissingPolicies](../../../apps/api/src/modules/policies/repositories/source-policy.repository.ts#L126)가 묶음으로 쓴다. | 상세 리뷰 |
| 7. 검수 | [updateReviewCandidates](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L140) → [lockCollectionReviewRows](../../../apps/api/src/modules/policies/repositories/policy-write-lock.ts#L35) → [loadReviewHistory](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L182) → [decidePolicyReview](../../../apps/api/src/modules/policies/rules/reviews/policy-review-decision.ts#L25) → [saveReviewChanges](../../../apps/api/src/modules/policies/services/reviews/policy-reviews-write.service.ts#L23) | 수집된 원본의 대기 후보와 공개본을 기본 키 순서로 잠근다. 원본과 공개본, 대기 후보, 거절 이력을 대조해 대체할 후보를 먼저 닫는다. | 상세 리뷰 |
| 8. 중복 | [selectChangedDuplicateSourceIds](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L18) → [refreshDuplicateRelationsV1](../../../apps/api/src/modules/policies/repositories/duplicate-relations-v1.repository.ts#L133) | [기존 중복 비교와 저장 방식](step-4.md#1-동작-흐름)을 유지한다. 변경된 원본과 누락 상태가 바뀐 원본을 확인한다. | 흐름 확인 |
| 9. 확정 | [saveCommittedResult](../../../apps/api/src/modules/ingestion/repositories/ingestion-run.repository.ts#L169) → [commitCollection](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L208) | 4번에서 넘긴 `saveRunResult`를 5번에서 호출한다. 정책과 같은 트랜잭션에 집계와 수집 시각을 기록한다. 여기서 실패하면 모두 취소된다. | 상세 리뷰 |
| 10. 종료 | [finishRun](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L277) → [finish](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L219) → [finishTransaction](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L260) | 별도 연결에서 실행 행을 잠근다. DB 반영 증거를 확인하고 원래 연결의 출처 잠금을 해제한 뒤 성공 또는 실패를 확정한다. | 상세 리뷰 |
| 검수 | [runReviewTransaction](../../../apps/api/src/modules/policies/services/reviews/policy-review-transaction.ts#L37) → [findReviewForUpdate](../../../apps/api/src/modules/policies/repositories/policy-review.repository.ts#L129) | 후보마다 전역 잠금을 얻고 원본, 후보, 공개본을 다시 읽는다. 일괄 요청은 각 항목의 확정 여부를 별도로 반환한다. | 상세 리뷰 |
| 보조 | [로그](../../../apps/api/src/modules/ingestion/services/ingestion-log.service.ts), [오류 응답](../../../apps/api/src/common/api-exception.filter.ts), [경로 시험](../../../apps/api/test/live/ingestion-paths.live.mjs) | 안전한 오류 코드와 실제 응답, DB 행, 진단 로그를 3~6절에서 대조했다. | AI 검증 위임 |

### 장애가 발생했을 때 읽을 곳

- **웹 접수 응답이 유실되면** [finishLostAcceptance](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L262)에서 별도 연결로 확인한 접수 행을 정리한다. 같은 요청으로 수집을 한 번 더 실행하지 않는다.
- **저장이 충돌하면** [rollbackForRetry](../../../apps/api/src/modules/policies/services/collection/policy-collection-write.service.ts#L218)에서 롤백 성공과 연결 상태를 확인한다. 교착 또는 직렬화 충돌만 한 번 재시도한다.
- **커밋 응답이 유실되면** [handleFailure](../../../apps/api/src/modules/ingestion/services/ingestion.service.ts#L243) → [discard](../../../apps/api/src/modules/ingestion/connection/ingestion-connection.ts#L174) → [finishTransaction](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L260) 순으로 따라간다. 통신 실패만으로 미반영을 단정하지 않는다.
- **프로세스를 강제 종료한 뒤에는** [서버 시작](../../../apps/api/src/main.ts#L79) → [recover](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L131) → [recoverWhileLocked](../../../apps/api/src/modules/ingestion/services/ingestion-runs.service.ts#L168) → [markInterrupted](../../../apps/api/src/modules/ingestion/repositories/ingestion-run.repository.ts#L213)에서 이전 실행의 확정 결과를 보존하는지 확인한다.

### 핵심 학습 기술

| 개념 | 실제 코드에서 확인할 부분 |
|---|---|
| 세션 잠금과 트랜잭션 잠금 | 출처 키 `202610180001`, `202610180002`는 수집 전용 연결이 유지한다. 공통 키 `202610180003`은 정책 저장이나 검수 트랜잭션이 끝나면 자동으로 풀린다. |
| READ COMMITTED 격리 수준 | 잠금 획득과 정책 조회를 별도 SQL로 실행한다. 대기하던 정부24가 잠금을 얻은 뒤 시작하는 조회에서 앞선 커밋을 볼 수 있다. |
| 실행 증거 | 정책과 같은 트랜잭션에서 집계와 수집 시각을 기록한다. 확정 응답을 잃어도 별도 연결로 이 행을 확인해 누락을 다시 더하지 않는다. |

## 2. SPEC 대비 확인

| 명세 | 검증 방법과 결과 |
|---|---|
| 2.1, 7.4, 8.1 / T4-14 | 같은 요청 ID가 서로 다른 출처에서 각각 202로 접수됐다. 같은 출처 재전송은 200, 실행 중 다른 요청은 409였다. 웹, CLI, 기존 예약의 여섯 선점 순서 모두 실행 한 건이었다. |
| 4.2, 5.1 / T4-04, 08 | Y01이 참조한 G01을 뒤에서 저장해 한 쌍을 생성했다. 다음 정부24 호출이 403으로 실패해도 온통청년의 누락만 반영됐다. |
| 7.2, 8.1 / T4-15 | 검수의 전역 대기 5초와 일괄 행 잠금 2초를 각각 검증했다. 개별은 503, 일괄은 해당 후보만 실패했다. 수집과 검수 경합에서 오래된 승인과 부분 저장을 막았다. |
| 8.1~8.2 / T4-16 | 실제 교착과 직렬화 실패, 세션 종료, 접수와 커밋 응답 유실, CLI 동작 중 API 재시작, 로그와 정리 장애를 재현했다. 상태 확인 불가는 `STATE_UNVERIFIED`, 반영 불명은 `UNKNOWN`과 빈 집계(null)로 유지됐다. |
| 7.4, 8.2 / T4-18 | 관리자 인증, 출처, 요청 ID, 요청 본문, 호출 제한과 이전 집계 호환 테스트가 통과했다. HTTP 오류와 로그에서 SQL, 키, 원본 예외를 제외했다. |

## 3. 테스트 결과

격리 DB의 접속 정보는 Git에서 제외한 `.local/mvp4-step5/database.env`로 지정했다. 루트에서 아래 명령을 실행했다.

```bash
npm run build --workspace apps/api
npm run migration:run
npm run migration:show
npm run typecheck
npm test
node --check apps/api/test/fixtures/ingestion-paths.preload.cjs
node --check apps/api/test/live/ingestion-paths.live.mjs
STEP31_REAL=0 STEP31_EVIDENCE_PATH="$d/paths.json" node --test apps/api/test/live/ingestion-paths.live.mjs
git diff --check
```

`$d`는 저장소의 `.local/mvp4-step5` 절대 경로다. 최종 재검증은 같은 PostgreSQL의 별도 DB `mvp4_step5_review`와 `apps/api`에서 아래 명령으로 실행했다.

```bash
node --experimental-vm-modules ../../node_modules/jest/bin/jest.js --runInBand --verbose --runTestsByPath test/ingestion/execution/ingestion-run.integration.spec.ts test/policies/reviews/policy-review-transaction.spec.ts test/policies/reviews/policy-review-concurrency.integration.spec.ts test/admin/admin-batch-reviews.integration.spec.ts test/policies/reviews/policy-review-retry.integration.spec.ts test/policies/reviews/policy-review-approval.integration.spec.ts test/policies/reviews/policy-review-rejection.integration.spec.ts test/policies/collection/policies-write.spec.ts test/policies/collection/policy-storage-retry.integration.spec.ts test/policies/collection/source-policy-storage.integration.spec.ts test/policies/collection/policy-collection-write.integration.spec.ts
node --experimental-vm-modules ../../node_modules/jest/bin/jest.js --runInBand --verbose --runTestsByPath test/policies/reviews/policy-review-batch-execution.integration.spec.ts test/admin/admin-review-actions.integration.spec.ts test/policies/reviews/policy-reviews-batch.integration.spec.ts test/policies/reviews/policy-reviews-batch.spec.ts
```

| 실행 | 결과 | 근거 파일 |
|---|---|---|
| 전체 단위, 통합 검증 | 105개 파일 3,126건 통과 | `all.log` |
| 최종 검수 후 소유 세션, 충돌, 검수 대기 등 재검증 | 11개 파일 317건 통과 | `recheck.log` |
| 검수 실행 제한과 HTTP 응답 재검증 | 4개 파일 137건 통과 | `verify-reviews.log` |
| 프록시와 독립 프로세스 시험 | 27건 통과, 실제 온통청년 계정을 쓰는 기존 시험 1건 제외 | `paths.log`, `paths.json` |
| 빌드, 타입, 기존 이관 확인 | 통과. 이관 7개 적용, 새 이관 없음 | `build-final.log`, `type-final.log`, `migration-show.log` |

전체 실행과 재검증 건수는 중복되므로 합산하지 않았다. 수집 대기 초과 시험은 60,665ms, 개별과 일괄 검수 동시 대기 시험은 5,350ms였다. 두 값은 각 시험 전체의 소요 시간이다.

### AI 코드 리뷰 결과

| 확인 범위 | 발견사항과 조치 | 재검증 |
|---|---|---|
| 수집 잠금과 소유자 | 일반 쿼리 응답 제한 30초가 DB의 60초 대기를 중단할 수 있었다. 전역 잠금 명령만 응답 여유 5초를 두고 외부 호출 후 소유자를 다시 검사한다. | 실제 시간 초과, 소유 세션 강제 종료, 출처 잠금 해제 시 저장 차단 |
| 검수 오류 경로 | 개별 검수의 롤백 성공 여부를 확인할 수 있도록 공통 실행 경로를 사용했다. 일괄 전용 SQL 응답 10초와 행 잠금 2초를 개별 요청에서 분리했다. | 취소 실패 시 연결 폐기와 재시도 0회, 응답 유실 시 상태 재확인 |
| 잠금 순서와 이전 시험 | 이전 직렬화 시험이 이미 잠긴 공개 행을 두 번째 연결에서 변경하려다 멈췄다. 누락 정책의 공개 행에서 실제 충돌을 일으키고 롤백 뒤 경쟁 기준본을 변경했다. 정렬 검증은 기본 키와 ORM이 만든 별칭을 대조한다. | 실제 `40001`과 `40P01` 뒤 한 번 재시도, 최신 기준본으로 재판정 |
| 부팅과 예약 | 부팅 복구를 두 출처로 확대했다. 첫 경로 시험에서 웹의 중복 로그를 예약 결과로 읽어 명령줄 실행이 먼저 끝났다. 예약의 중복 로그를 기다리도록 수정했다. | 여섯 순서 모두 1건 접수, 정부24 부팅 복구 통과 |

### 수집 모듈과 테스트 경로 정리

- [출처별 수집과 변환](../../../apps/api/src/modules/ingestion/sources/)은 `sources/`, [전용 연결과 출처 잠금](../../../apps/api/src/modules/ingestion/connection/)은 `connection/`에서 찾는다. 실행 순서를 볼 때는 기존대로 `IngestionService.executeRun`부터 읽는다.
- [API 테스트](../../../apps/api/test/)에서 단위 시험과 통합 시험을 업무별로 묶었다. 수집 실행은 `ingestion/execution/ingestion-run`, 종료 처리는 `ingestion/execution/ingestion-finish`로 구분한다. 별도로 실행하는 스크립트 6개는 [live/](../../../apps/api/test/live/)에 있다.
- 코드 검토에서 이동한 125개 파일과 참조 경로를 이전 커밋 `9cd17de`와 대조했다. 이관 파일은 출처별 함수의 경로만 변경했다. SQL, 수집 처리 순서, 잠금 범위와 테스트 기대값은 유지했다.
- API 빌드와 전체 타입 검사를 통과했다. `npm test`에서 105개 파일 3,133건이 통과했다. 최종 위치에서 같은 105개 파일이 발견되며, 위치를 다시 조정한 온통청년 수집과 공통 정규화 시험, 관리자 CLI 시험도 다시 통과했다.
- `STEP31_REAL=0 node --test apps/api/test/live/ingestion-paths.live.mjs`로 격리 DB와 로컬 응답을 사용한 27건이 통과했다. 실계정 전용 1건은 제외했다. 검증 로그는 로컬 `.local/mvp4-step5/structure/`에 있다.

### 전체 리팩토링 검증

- 실행 서비스에서 출처별 수집과 변환을 분리했다. 기존 `collectAndSave`에 묶여 있던 처리 순서는 이제 `executeRun`에서 보인다. 전용 연결의 시간 제한, 잠금 해제, 연결 폐기는 `ingestion-connection.ts`에서 읽는다.
- 저장 호출은 위치 인자 6개를 연결과 입력 객체로 정리했다. `onSaveAttempt`는 시도 로그를, `saveRunResult`는 정책과 함께 확정할 실행 증거를 맡는다. [단계 순서와 실패 차단 시험](../../../apps/api/test/ingestion/execution/ingestion-run.spec.ts)에서 원본 두 건에 지역표를 한 번 읽고, 변환 단계 기록 실패 시 저장을 시작하지 않는지 확인했다.
- 중복 탐지 저장소, 중복 판정 규칙, 이관 파일은 기준 커밋 `abbf589`와 동일하다. [401건 저장 시험](../../../apps/api/test/policies/collection/policy-collection-write.integration.spec.ts#L306)에서 200건, 200건, 1건씩 조회하고 전체 읽기 쿼리 24회, 기존 관계 조회 1회를 유지했다. 운영 규모의 잠금 보유 시간은 8절의 후속 측정 대상이다.

| 검증 | 결과 |
|---|---|
| 타입 검사와 API 빌드 | `npm run typecheck`, `npm run build --workspace apps/api` 통과 |
| 전체 단위·통합 시험 | `npm test` 105개 파일 3,133건 통과. 별도 실행한 관련 단위 시험 103건은 중복 집계하지 않았다. |
| 실제 실행 경로 | 로컬 HTTP 응답과 PostgreSQL 17에서 웹, 명령줄, 예약, 중단 복구 27건 통과. 온통청년 실계정 시험 1건 제외 |
| 저장 순서 | 정부24 세션 143은 온통청년 세션 142의 전역 잠금을 기다리는 동안 원본 행에 접근하지 않았다. 두 실행 후 원본 3건, 검수 대기 3건, 중복 관계 1건, 공개 0건이었다. |
| 강제 종료 | 정부24 커밋 직후 종료하고 재시작하자 실행은 `INTERRUPTED`, 반영 결과는 `COMMITTED`였고 신규 1건이 유지됐다. |

재검증 로그와 DB 관측값은 로컬 `.local/mvp4-step5/refactor-all/`의 `all.log`, `paths.log`, `paths.json`에 있다. 뒤의 4~6절은 최초 구현 당시의 검증 기록이다.

### 수집과 변환 리팩토링 재검증

[fetchPolicies](../../../apps/api/src/modules/ingestion/services/policy-collector.service.ts#L29)에서 출처별 수집을 시작한다. [요청 시도 기록](../../../apps/api/src/modules/ingestion/sources/page-attempt.ts#L15)은 두 출처가 공유한다. 이번 시도 번호와 직전 실패의 번호를 구분하고, 기록과 경고 출력이 모두 실패해도 요청은 진행한다.

| 경로 | 검토한 동작과 결과 |
|---|---|
| [온통청년 재시도](../../../apps/api/src/modules/ingestion/sources/youth-center/youth-center.client.ts#L99) → [한 번의 요청 판정](../../../apps/api/src/modules/ingestion/sources/youth-center/youth-center.client.ts#L137) | 보관 응답을 순서대로 재생했다. 32페이지의 `e003`에서 즉시 중단해 앞선 3,100건을 저장 경로로 넘기지 않았다. |
| [정부24 전체 수집](../../../apps/api/src/modules/ingestion/sources/gov24/gov24.client.ts#L25) → [페이지 요청과 한도 관리](../../../apps/api/src/modules/ingestion/sources/gov24/gov24-page-request.ts#L100) → [정책 변환](../../../apps/api/src/modules/ingestion/sources/gov24/gov24-policy.transform.ts#L284) | 로컬 HTTP 서버에서 보관 응답을 재생했다. 세 요청 경로에서 빈 페이지와 첫 페이지 재확인을 포함한 39회의 요청 순서와 시도 기록이 일치했다. |

기준 커밋 `abbf589`와 수정본에 같은 원본을 넣고 변환 결과 전체를 입력 순서대로 직렬화해 지문을 비교했다. 온통청년 3,100건과 정부24 10,898건 모두 일치했다. 온통청년은 양쪽 모두 빈 지역표를 사용했다. 변환만 5회씩 측정한 중앙값은 온통청년 293 → 314ms, 정부24 1,204 → 1,147ms였다. 온통청년 변환 함수는 변경하지 않았으며 실행별 편차가 있어 이 측정으로 운영 성능을 판단하기는 어렵다.

추가한 3건은 두 출처의 직전 실패 전달과 정부24의 진단 출력 장애를 검증한다. 타입 검사와 API 빌드, 전체 테스트 105개 파일 3,131건이 통과했다. 별도 실행 경로 시험은 27건 통과, 실계정 전용 1건 제외다. 최초 기준 시험에서 격리 DB를 다시 시작하며 포트가 바뀌어 연결 오류가 발생했다. 새 포트로 다시 실행해 변경 전 561건이 통과했다. 검증 로그는 로컬 `.local/mvp4-step5/refactor1/`에 남겼다.

## 4. DB 상태 변화

[두 출처 경로 시험](../../../apps/api/test/live/ingestion-paths.live.mjs)에서 실행한 조회 중 일부다. 전체 시각과 행은 로컬 `.local/mvp4-step5/paths.json`의 `T4-14,16`, `T4-16` 항목에 있다.

```sql
SELECT r.source,r.id,r.owner_pid,a.xact_start,
       (l.classid::bigint << 32) + l.objid::bigint AS key
FROM ingestion_runs r JOIN pg_stat_activity a ON a.pid=r.owner_pid AND a.backend_start=r.owner_backend_start
JOIN pg_locks l ON l.pid=a.pid WHERE l.locktype='advisory' AND l.granted ORDER BY r.source;

SELECT r.source,r.owner_pid,l.granted,pg_blocking_pids(l.pid) AS blockers,
       EXISTS (SELECT 1 FROM pg_locks x WHERE x.pid=l.pid AND x.relation='source_policies'::regclass) AS touched
FROM pg_locks l JOIN ingestion_runs r ON l.pid=r.owner_pid
WHERE l.locktype='advisory' AND l.classid=(202610180003::bigint >> 32)::oid
  AND l.objid=(202610180003::bigint & 4294967295)::oid AND l.objsubid=1 ORDER BY l.granted DESC;

SELECT id,decision,needs_review,revision,evidence->'codes' AS codes FROM policy_duplicate_relations;
SELECT external_id,missing_count FROM source_policies ORDER BY external_id;
SELECT id, status, COALESCE(raw_snapshot->>'plcyNm',raw_snapshot->'serviceList'->>'서비스명') AS title
FROM policy_reviews ORDER BY id LIMIT 5;
SELECT id, trigger, request_id, status, commit_outcome, result, failures FROM ingestion_runs ORDER BY accepted_at LIMIT 5;
```

### 호출과 저장 순서

2026-12-20 협정 세계시(UTC) 기준이다. 온통청년 Y01의 상세 링크가 정부24 서비스 G01을 가리킨다. 양쪽 첫 응답을 잠시 보류해 외부 호출이 88ms 겹쳤다. 이후 온통청년을 커밋 직전까지 진행시키고 정부24의 전역 잠금 대기를 관측했다.

| 출처 | 첫 HTTP 요청 수신 → 응답 | owner_pid 소유 세션 | key 출처 잠금 | xact_start 외부 호출 중 트랜잭션 시작 |
|---|---|---:|---|---|
| 온통청년 | 03:25:07.068 → 03:25:07.175 | 622 | 202610180001 | NULL |
| 정부24 | 03:25:07.087 → 03:25:07.177 | 623 | 202610180002 | NULL |

| 출처 | granted 전역 잠금 보유 | blockers 차단 PID | touched 원본 테이블 접근 | 커밋 응답 뒤 WORK_FINISHED 로그 |
|---|---|---|---|---|
| 온통청년 | true | [] | true | 03:25:31.312 |
| 정부24 | false | [622] | false | 03:25:31.342 |

일시 정지 중 독립 조회에서 원본은 0건이었다. 잠금을 풀고 정부24가 G01을 저장하면 먼저 확정된 Y01과 비교한다. 두 번째 수집에서는 정부24 목록에 403을 반환하고 온통청년에서 Y02를 제외했다. 같은 온통청년 요청을 재전송해도 누락은 한 번만 반영됐다.

| 시점 | 실행 | 원본 | 내용 검수 | 공개본 |
|---|---:|---:|---:|---:|
| 격리 DB 초기 | 0 | 0 | 0 | 0 |
| 양쪽 첫 수집 종료 | 2 | 3 | 3 | 0 |
| 후속 두 실행과 동일 요청 재전송 후 | 4 | 3 | 3 | 0 |

| external_id 원본 식별자 | missing_count 누락 횟수 | title 검수 스냅샷 제목 | 검수 id | 상태 |
|---|---:|---|---|---|
| G01 | 0 | 정부24 사업 | bb48b89b-63d3-4b6b-ae6e-9a8025347fa0 | PENDING |
| Y01 | 0 | 청년 정책 | 3ddfbd72-491b-4933-bd20-ac8861feb7b0 | PENDING |
| Y02 | 1 | 독서실 이용료 | 62887137-1503-4a3a-a1a2-4c75721b25a8 | PENDING |

| 관계 id | decision 판단 | needs_review 검수 필요 | revision 버전 | codes 근거 |
|---|---|---|---:|---|
| 173e6147-cd87-4917-bb24-c67fca372e84 | UNDECIDED | true | 1 | CROSS_SOURCE_ID |

| 실행 id | status 실행 상태 | commit_outcome DB 반영 | result 또는 failures 요약 |
|---|---|---|---|
| e631bccc-6d50-4ba8-ba9c-5a5a2e68ef47 | SUCCESS | COMMITTED | 온통청년 신규 2 |
| 4b205e43-7d53-4164-a539-497b772bcbb9 | SUCCESS | COMMITTED | 정부24 신규 1 |
| d91dbb72-274b-4b27-88c8-a230e831497c | SUCCESS | COMMITTED | 온통청년 동일 1, 누락 1 |
| f1c5fd69-dace-496e-846f-54441a729dd3 | FAILED | NOT_COMMITTED | 정부24 serviceList 403, 집계 null |
| 13d6a197-2d55-4511-ba36-b022ffaacfd8 | INTERRUPTED | COMMITTED | 별도 강제 종료 시험. 정부24 신규 1, PROCESS_INTERRUPTED |

실패 뒤 정부24의 마지막 정상 수집 시각은 첫 성공의 `2026-12-20T03:25:31.269Z`였다. 별도 강제 종료 시험에서는 부팅 직후 상태 API를 호출하기 전에 DB를 읽었다. 원본과 후보는 각 1건이었고 정상 이력은 없었다. 같은 요청 재접수 뒤에도 정부24 호출 수는 9회로 유지됐다.

### 저장 끝에서 오류를 넣은 경우

[실행 증거 취소 시험](../../../apps/api/test/ingestion/execution/ingestion-run.integration.spec.ts)에서 기존 원본 1건을 두고 3건을 2건씩 나눠 저장했다. 같은 트랜잭션에서 원본 4건, 기존 원본 누락 1회, 후보 3건, 중복 관계 1건과 `COMMITTED` 증거를 확인한 직후 예외를 발생시켰다. 독립 조회에서 원본과 공개본은 처음과 같았고 누락 0회, 후보와 관계 0건이었다. 실행은 `FAILED / NOT_COMMITTED`로 종료됐고 결과가 null이었다.

## 5. 입출력 타입과 실제 예시

[공용 수집 계약](../../../packages/shared/src/admin-ingestion.ts)에서 사용한 타입이다.

```ts
export interface IngestionRunRequest { source?: IngestionSource; requestId: string }
export interface IngestionRunResult {
  counts: { NEW: number; CHANGED: number; UNCHANGED: number; MISSING: number };
  reviewCreatedCount: number;
  reviewSupersededCount: number;
}
```

| 필드 | 의미 | 정부24 첫 실행 값 |
|---|---|---|
| source, requestId | 출처와 요청 식별자 | gov24, f712d9db-964e-4c2d-a857-63aed0edc67c |
| counts | 신규, 변경, 동일, 누락 | 1, 0, 0, 0 |
| reviewCreatedCount, reviewSupersededCount | 후보 생성, 대체 | 1, 0 |

입력과 완료 후 `run.result`를 차례로 표시했다.

```json
{"source":"gov24","requestId":"f712d9db-964e-4c2d-a857-63aed0edc67c"}
```

```json
{"counts":{"NEW":1,"CHANGED":0,"UNCHANGED":0,"MISSING":0},"reviewCreatedCount":1,"reviewSupersededCount":0}
```

## 6. API 호출 결과

테스트는 기존 관리자 인증을 거쳤다. [실제 프록시 요청](../../../apps/api/test/live/ingestion-paths.live.mjs)과 [검수 HTTP 요청](../../../apps/api/test/admin/admin-batch-reviews.integration.spec.ts)에서 확인한 필드다.

| 요청 | SPEC 기준과 실제 응답 | 결과 |
|---|---|---|
| POST /api/v1/admin/ingestion/runs | 같은 요청 ID로 두 출처 각각 202, 정부24 재전송 200과 기존 실행 ID, 새 요청 충돌 409와 현재 실행 ID | 일치 |
| GET /api/v1/admin/ingestion/status | 정부24 실패 실행과 이전 정상 실행을 구별하고 해당 출처만 반환 | 일치 |
| POST /api/v1/admin/reviews/:id/approve | 전역 잠금 대기 초과 503과 미반영 안내 | 일치 |
| POST /api/v1/admin/reviews/batch-reject | 200. 첫 후보 FAILED / SERVICE_UNAVAILABLE, 다음 후보 SUCCESS. 개별 및 일괄 첫 후보는 대기, 다음 후보는 거절 | 일치 |

개별 검수 오류 응답에서 확인한 내용이다.

```json
{"code":"SERVICE_UNAVAILABLE","message":"잠금 대기 시간을 초과해 검수가 반영되지 않았습니다."}
```

## 7. 화면 확인

웹 화면 변경 없음. 실제 Next.js 프록시를 거친 관리자 인증과 수집 요청은 6절에서 확인했다.

## 8. 남은 문제와 미검증 범위

- 외부 응답은 로컬 HTTP로 재현했다. 온통청년 실계정 전용 시험은 제외했고 정부24 실제 계정 인수는 Step 3의 권한과 한도 확인이 남아 있다.
- 관계 결정과 그룹 전환 경합은 Step 6~7, DB 예약 경쟁은 Step 11에서 확인한다.
- 이번 60초는 전역 잠금 **대기** 상한이다. Step 4의 대규모 첫 수집에 걸린 105.20초에는 종료 처리도 포함된다. 실제 규모에서 잠금 **보유** 시간이 길면 뒤 출처가 대기 초과로 실패할 수 있어 Step 13에서 구간별로 측정한다.

### 병합 전 필수 확인

| 항목 | 확인 근거 | 상태 |
|---|---|---|
| 소유 세션과 저장 경계 | 1절의 호출 순서와 재시도 조건 | 사용자 검수 대기 |
| 상태 판정과 데이터 보존 | 3~6절의 검증, 대기 초과와 응답 유실 구분 | AI 검토 및 테스트 통과 |
| 이관, 인증, 공개본 | 새 이관과 권한 변경 없음. 첫 두 실행의 공개 0건 | 확인 |
| 병합 요청(PR) 범위와 자동 검사 | `mvp4/step-05`에서 검토한 커밋과 비교 | PR 생성 후 사용자 확인 |

## 9. 추천 커밋

`feat(mvp4-step5): 출처별 병렬 수집과 정책 저장 직렬화 및 실행 복구 검증`
