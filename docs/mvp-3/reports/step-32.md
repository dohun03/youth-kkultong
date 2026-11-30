# MVP 3 Step 32 검증 리포트

- 작성 시각: 2026-11-30 17:48 KST(한국 표준시)
- Step 목표: 전체 회귀를 실행하고 T3-01~51의 검증 근거와 남은 인수 조건을 연결
- 실행 환경: Node.js 24.18.0, PostgreSQL 17.11, 실제 NestJS API와 Next.js 프록시, 설치된 Chromium
- 상태: Step 32 완료. 후속 [Step 33 웹 인수](step-33.md)와 [Step 34 복원·전환 재현](step-34.md) 완료, [Step 35 대상 적용 및 최종 인수](step-35.md) 완료.

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN 완료 조건 | 2개 모두 충족, 51개 검증 대응표 작성 |
| 전체 타입 검사와 API 빌드 | 통과 |
| API 전체 회귀 | 99개 파일, 2,986건 모두 통과 |
| 웹 회귀 | 중복 실행을 제외한 332건 모두 통과, 실제 외부 수집 1건은 별도 제외 |
| DB 보존 | 개발 5개 테이블의 건수와 내용 해시 동일, Step 32 임시 DB·세션 각각 0개 |
| 검증 누락 보완 | T3-23 실제 DB 교착 2건을 HTTP(웹 요청) 통합 테스트에 추가, 승인과 거절 모두 통과 |
| Step 32 종료 시점의 최종 인수 | Step 33~35 미실행. 후속 Step 33~34 완료 근거는 아래 대응표에 연결 |

Step 31 완료, 깨끗한 작업 트리와 PLAN 및 SPEC의 일치를 확인했다. 제품 소스, API 계약, DB 스키마와 패키지는 변경하지 않았다. 실제 교착 통합 검증을 보완하고 합성 실행 기록의 시각 준비 오류를 수정했다. 새 테스트 파일이나 제품 모듈은 추가하지 않았고, 새 리포트는 기존 `reports/`에 배치했다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[타입 검사와 API 빌드] --> B[새 격리 DB에서 전체 API 회귀]
  B --> C[실제 로그인과 프록시를 통한 기존 웹 회귀]
  C --> D[T3-01~51의 근거와 한계 대조]
  D --> E[누락된 실제 교착 HTTP 검증 보완]
  E --> F[Step 32 결과와 후속 미실행 항목 기록]
  F --> G[Step 33~35 요청 대기]
```

교착 검증에서는 상대 연결이 후보 행을 보유한 동안 HTTP 요청이 원래 구현대로 원본 → 후보 잠금을 진행한다. 상대 연결이 같은 원본을 요청하면 실제 순환 대기가 생긴다. PostgreSQL이 HTTP 측 트랜잭션을 `40P01`로 취소한 뒤 기존 서비스가 전체 ROLLBACK(트랜잭션 취소)과 새 트랜잭션 재시도를 수행한다. 뒤 후보는 별도 트랜잭션으로 계속 처리한다. 검증 전용 연결의 교착 감지 시간만 조절하며 DB 오류 코드를 만들어 던지지 않는다.

## 2. SPEC 대비 확인과 T3-01~51 대응표

경로 약어: API 테스트는 `apps/api/test/`, 웹 테스트는 `apps/web/test/`다. 아래 파일은 상대 경로로 해당 폴더에서 찾는다. `기존 근거`는 이번 Step의 재실행과 구분한 이전 실제 실행 기록이다. 후속 항목의 미실행은 현재 회귀 통과와 별개이며 전체 시나리오의 최종 충족 판정은 [Step 35](step-35.md)에서 모두 충족으로 확정했다.

후속 갱신(2026-11-30): [Step 33 웹 인수](step-33.md)와 [Step 34 실제 복원·전환 재현](step-34.md)이 완료됐다. Step 32 회귀 결과는 당시 기록을 유지하고 마지막 열에는 Step 35까지의 후속 완료와 최종 충족 판정을 반영했다.

| 번호 | 확인할 결과 | 검증 위치 | Step 32 결과 | 후속 인수 상태 / 담당 Step |
|---|---|---|---|---|
| T3-01 | 60개 원본 필드의 유일한 매핑과 비교 제외 | API `policy-review-importance.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-02 | 단독·혼합 최고 등급과 NEW의 NULL | API `policy-review-importance.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-03 | 미분류 필드 HIGH, 정렬된 키와 상세 안내 | API `policy-review-importance.spec.ts`, `admin-reviews.integration.spec.ts`; 웹 `admin-importance.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-04 | NULL, 누락, 공백, 배열과 중첩 객체 비교 | API `policy-field-diff.spec.ts`, `policy-review-importance.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-05 | 조회수 제외와 수정 시각 LOW, 후보 규칙 유지 | API `policy-review-importance.spec.ts`, `ingestion-success.integration.spec.ts`, `youth-center-policy-hash.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-06 | 손상·차이 없음 HIGH와 기존 승인 검증 | API `policy-review-importance.spec.ts`, `policy-review-checks.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-07 | 과거 스냅샷 기준 보존과 목록·상세 동일 분류 | API `admin-reviews.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-08 | 제목·유형·중요도 AND와 잘못된 query 거부 | API `admin-validation.spec.ts`, `admin-reviews.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-09 | 전체 후보의 세 정렬과 시간·UUID(고유 식별자) 동률 | API `policy-review-pending-list.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-10 | 뒤쪽 중요 후보도 분류·필터 후 페이지 분리 | API `policy-review-pending-list.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-11 | 0건·초과 페이지와 처리 후 마지막 페이지 복구 | API `policy-review-pending-list.integration.spec.ts`; 웹 `admin-importance.live.mjs`, `admin-reviews.browser.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-12 | 관리자 20/50/100과 기존 이력·누락·공개 계약 | API `admin-reviews.integration.spec.ts`, `admin-missing-policies.integration.spec.ts`, `policy-search.integration.spec.ts`; 웹 `admin-history.browser.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-13 | 5,000건의 세 정렬 p95, SELECT 횟수와 메모리 | API `admin-review-list-performance.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-14 | 상세 복귀와 새로고침의 전체 목록 조건 복원 | 웹 `admin-importance.live.mjs`, `admin-reviews.browser.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-15 | 잘못된 세션·저장소 오류와 신규+중요도 정리 | 웹 `admin-reviews.browser.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-16 | 현재 페이지만 선택, 이동·재조회 시 초기화 | 웹 `admin-reviews.browser.mjs`, `admin-importance.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-17 | 모달 확인·사유·중복 제출과 키보드 초점 | 웹 `admin-batch-reviews.browser.mjs`, `admin-accessibility.browser.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-18 | 1~100건, 중복·한 항목 오류의 전체 쓰기 차단 | API `admin-batch-validation.spec.ts`, `admin-batch-reviews.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-19 | 후보별 잠금·해시와 공개 UUID·조회수 보존 | API `policy-reviews-batch.integration.spec.ts`, `policy-review-approval.integration.spec.ts`; 웹 `admin-flow.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-20 | 공통 거절 사유, 공개 보존과 동일 해시 재수집 | API `policy-reviews-batch.integration.spec.ts`, `policy-review-rejection.integration.spec.ts`, `policy-collection-write.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-21 | 혼합 결과, 집계 합과 뒤 후보 계속 처리 | API `policy-reviews-batch.integration.spec.ts`, `admin-batch-reviews.integration.spec.ts`; 웹 `admin-importance.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-22 | 일괄·개별·수집의 경쟁과 중복 방지 | API `policy-review-concurrency.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-23 | 잠금 시간 초과, 실제 교착과 재시도·뒤 후보 | API `policy-review-batch-execution.integration.spec.ts`, `admin-batch-reviews.integration.spec.ts`의 신규 실제 교착 2건 | 회귀 통과, 실제 교착 2건 포함 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-24 | 확정 응답 유실, 실제 프록시 100건·30초와 DB 무응답 | API `policy-review-batch-execution.integration.spec.ts`, `admin-batch-reviews.integration.spec.ts`; 웹 `admin-importance.live.mjs`의 100건 승인·거절과 프록시 제한 | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-25 | 현재 관측값과 원래 성공 구분, 탭 복귀와 모달 유지 | 웹 `admin-batch-reviews.browser.mjs`, `admin-importance.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-26 | 인증·Origin과 64KiB·16KiB 경계 | API `admin-access.spec.ts`, `request-body-limits.spec.ts`, `admin-batch-reviews.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-27 | Migration 보존과 실행 테이블 제약조건 | API `ingestion-run-migration.integration.spec.ts`, `policy-review-migration.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-28 | 시작 버튼 중복 방지와 완료 전 202·실행 ID | API `admin-ingestion-start.integration.spec.ts`; 웹 `admin-ingestion.live.mjs`; 기존 [Step 30 실제 버튼 수집](step-30.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-29 | 같은 requestId의 접수 전후 경쟁과 중복 방지 | API `admin-ingestion-start.integration.spec.ts`; 기존 [Step 31 프록시·프로세스](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-30 | 응답 유실, 재진입·타 경로·저장소 오류와 ID 보존 | 웹 `admin-ingestion.live.mjs`; 기존 [Step 31 CLI/Cron(예약 실행) 중 원래 요청 조회](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-31 | 세 경로 잠금 선점과 CLI(명령줄 실행) 종료 코드 2 | API `ingestion-cli-process.integration.spec.ts`; 기존 [Step 31 여섯 선점 순서](step-31.md)의 `ingestion-paths.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-32 | 접수 쓰기 실패·확정 응답 유실·무응답과 외부 호출 차단 | API `admin-ingestion-start.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-33 | 정책·반영 증거 원자성과 정상 시각·같은 runId 로그 | API `ingestion-run.integration.spec.ts`, `ingestion-runs.integration.spec.ts`, `admin-ingestion.integration.spec.ts`; 기존 [Step 31 실제 외부 세 경로](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-34 | 실행 증거 쓰기 실패 시 정책·후보·조회수·누락 롤백 | API `ingestion-run.integration.spec.ts`, `policy-collection-write.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-35 | 외부·검증·변환·해시 실패의 상태와 NULL 집계 | API `ingestion-run.spec.ts`, `ingestion-failure.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-36 | 확정 응답 유실·무응답과 늦은 응답, 증거 복원 | API `ingestion-run.integration.spec.ts`, `ingestion-recovery.integration.spec.ts`, `ingestion-lock.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-37 | 로그·롤백·잠금·연결 정리 실패와 무응답 | API `ingestion-log.spec.ts`, `ingestion-run.spec.ts`, `ingestion-lock.spec.ts`, `ingestion-lock.integration.spec.ts`, `ingestion-cli-process.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-38 | 세 저장 전 경계 강제 종료 후 중단·반영 구분 | API `ingestion-recovery.integration.spec.ts`; 기존 [Step 31 세 경로 강제 종료](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-39 | COMMIT 후 강제 종료의 확정 집계 보존 | API `ingestion-recovery.integration.spec.ts`; 기존 [Step 31 세 경로 강제 종료](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-40 | API 재시작 중 별도 CLI의 소유 세션과 상태 유지 | API `admin-ingestion.integration.spec.ts`, `ingestion-recovery.integration.spec.ts`; 기존 [Step 31 실제 CLI 유지](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-41 | 오래된 행·PID 재사용·대응 행 없는 잠금 구분 | API `ingestion-recovery.integration.spec.ts`, `admin-ingestion.integration.spec.ts`; 웹 `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-42 | 종료·접수·정리 경쟁과 종료 로그 지연·DB 무응답 | API `ingestion-runs.integration.spec.ts`, `ingestion-recovery.integration.spec.ts`; 기존 [Step 31 행 잠금과 로그 지연](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-43 | DB·잠금 확인 불가를 idle로 오인하지 않고 회복 | API `admin-ingestion.integration.spec.ts`, `ingestion-recovery.integration.spec.ts`; 기존 [Step 31 실제 DB 접속 차단과 복구](step-31.md); 웹 `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-44 | 최초 인증·탭 복귀, 통신 오류·401·429와 requestId 보존 | 웹 `admin-auth.browser.mjs`, `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-45 | SQL·비밀값·HTML 비노출과 텍스트 표시 | API `admin-ingestion.integration.spec.ts`, `admin-ingestion-contract.spec.ts`, `admin-batch-reviews.integration.spec.ts`; 웹 `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-46 | 기존 공개·관리자·개별 검수·이력·누락·CLI·Cron 유지 | API 전체 99개 파일; 웹 `*.e2e.mjs`, `*.browser.mjs`, `admin-flow.live.mjs`, `admin-recovery.live.mjs`, `admin-importance.live.mjs`, `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-47 | 실행 요약을 포함한 백업을 별도 빈 DB에 실제 복원 | Step 32에서는 미실행, 후속 [Step 34 실제 복원](step-34.md) | Step 32 당시 미실행 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-48 | 혼합 실행의 접수 시각·ID 정렬, 20/50/100·query·인증 | API `admin-ingestion.integration.spec.ts` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-49 | 과거 상세·페이지·선택 주소와 탭 복귀 상태 유지 | 웹 `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-50 | 실행 중 과거 상세 유지와 새 접수의 상세·첫 페이지 | 웹 `admin-ingestion.live.mjs`; 기존 [Step 31 경쟁](step-31.md) | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |
| T3-51 | 빈 기록·초과 페이지·없는 ID와 영역별 오류·재시도 | API `admin-ingestion.integration.spec.ts`; 웹 `admin-ingestion.live.mjs` | 회귀 통과 | 최종 충족([Step 35](step-35.md)), Step 33~35 후속 인수 완료 |

## 3. 테스트 결과

실행 명령(프로젝트 루트):

```bash
npm run typecheck
npm run build --workspace apps/api
npm run typecheck --workspace apps/api
node /tmp/mvp3-step32-api-sequential.cjs
node /tmp/mvp3-step32-following.cjs
git diff --check
```

API 실행기는 새 빈 DB 생성 → 접속 이름 검증 → Migration(스키마 변경 기록) 적용 → 전체 99개 `*.spec.ts`의 순차 실행 → 해당 DB 제거와 잔여 조회를 수행했다. 일괄 HTTP, 프록시와 5,000건 성능 테스트는 각각 단독 실행하고 나머지 파일은 이름순 8개씩 나눴다. 각 묶음은 다음 실제 명령 형태를 사용했다. `DATABASE_URL`은 실행기가 생성한 격리 DB 주소로 메모리에서 전달했으며 비밀값은 기재하지 않는다.

```bash
node --expose-gc --experimental-vm-modules ../../node_modules/jest/bin/jest.js \
  --runInBand --silent --logHeapUsage --runTestsByPath <해당 묶음의 실제 파일 목록> \
  --json --outputFile=/tmp/mvp3-step32-api-group-N.json
```

전체 파일 목록과 각 테스트명·결과는 `/tmp/mvp3-step32-api-sequential-results.json`의 `results`에 저장했다. API 테스트에서 공용 타입과 Zod(입력 검증 라이브러리) 스키마도 검증한다. shared 패키지에는 별도 테스트 명령이 없다.

| API 묶음 | 파일 수 | 통과 테스트 | 결과 |
|---|---:|---:|---|
| 1 | 1 | 67 | 통과 |
| 2 | 1 | 10 | 통과 |
| 3 | 1 | 1 | 통과 |
| 4 | 8 | 285 | 통과 |
| 5 | 8 | 631 | 통과 |
| 6 | 8 | 129 | 통과 |
| 7 | 8 | 127 | 통과 |
| 8 | 8 | 132 | 통과 |
| 9 | 8 | 147 | 통과 |
| 10 | 8 | 225 | 통과 |
| 11 | 8 | 262 | 통과 |
| 12 | 8 | 138 | 통과 |
| 13 | 8 | 231 | 통과 |
| 14 | 8 | 215 | 통과 |
| 15 | 8 | 386 | 통과 |
| 합계 | 99 | 2,986 | 실패·제외 0건 |

### 5,000건 목록 성능

p95는 순차 측정값의 95백분위수이며, SELECT는 DB(데이터베이스) 조회다.

원본과 대기 5,000건, 각 정렬 준비 1회와 순차 20회, limit=100에서 HTTP 인증·조회·분류·정렬·응답 수신까지 측정했다. 각 요청은 SELECT 1회, 응답에는 원문 스냅샷이 없다.

| 정렬 | p95 | 기준 | 결과 |
|---|---:|---:|---|
| IMPORTANCE | 958.93ms | 2,000ms 이하 | 통과 |
| OLDEST | 950.29ms | 2,000ms 이하 | 통과 |
| NEWEST | 924.72ms | 2,000ms 이하 | 통과 |

측정 전/후 RSS(프로세스 상주 메모리)는 412,942,336/649,359,360바이트다. 이는 Jest와 NestJS가 공유하는 프로세스이며 DB와 브라우저는 제외한다. 개별 호출의 시간과 메모리는 `/tmp/mvp3-step7-performance.json`에 기록됐고 `/tmp/mvp3-step32-performance.json`에도 보관했다. 제품의 조회 방식이나 캐시는 변경하지 않았다.

### 웹 회귀

| 웹 검증 범위 | 최종 고유 통과 | 근거 |
|---|---:|---|
| 기존 목록·상세·접근성·이력·누락·인증의 6개 브라우저 파일 | 163 | `admin-importance.live.mjs`의 기존 회귀 실행 |
| 일괄 선택·확인·결과 재조회 | 35 | `admin-batch-reviews.browser.mjs`, 상위 실행의 기존 목록 중복 제외 |
| 실제 중요도 탐색·상태 복원·일괄 검수와 100건 프록시 | 15 | `admin-importance.live.mjs`의 상위 실행기 3개 제외 |
| 기존 개별 검수·UUID·인증 만료·응답 유실 | 7 | `admin-flow.live.mjs` 5건, `admin-recovery.live.mjs` 2건 |
| 수집 조회·기록·자동 갱신·접수 재확인 | 47 | `admin-ingestion.live.mjs`, 실제 외부 호출 1건 별도 제외 |
| 공개 목록·조건·상세·모바일·키보드 | 65 | `*.e2e.mjs` 59건과 실패했던 6건의 재실행 |
| 합계 | 332 | API 2,986건과 합하면 고유 검증 3,318건 통과 |

실행 결과 로그의 성공 테스트명을 대조해 고유 검증 332건을 확인했다. `admin-importance.live.mjs`는 기존 브라우저 파일을 중복 호출하므로 하위 163/84/84건과 상위 실행기 3건을 그대로 더하지 않았다. 같은 검증의 재실행도 최종 고유 건수에서 제외했다. 각 검증 위치의 최신 실행 결과를 합쳐 판정하며 초기 실패를 통과 수에 합산하지 않았다.

실제 웹 실행 명령은 다음과 같다. 합성 계정은 실행기가 임시 파일로 준비해 정상 로그인하며 종료 후 제거한다. `PLAYWRIGHT_MODULE`은 이미 설치된 Chromium 실행 파일 경로를 지정하는 임시 어댑터이고 브라우저 응답을 바꾸지 않는다.

```bash
# 공개 웹의 전체 회귀
FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step32-playwright.mjs \
npm run test:e2e --workspace apps/web

# API 종료 후 관리자 회귀와 공개 웹 실패 6건을 순차 재실행
node /tmp/mvp3-step32-following.cjs

# 합성 시각 준비 수정 후 42건 페이지 및 정상·실패 집계 재검증
node --check apps/web/test/admin-ingestion.live.mjs
node /tmp/mvp3-step32-web-fixture.cjs
```

마지막 실행기는 `admin-ingestion.live.mjs`에서 `실제 혼합 실행 42건|마지막 실행 상세와 마지막 정상|DB 반영 후 정리 실패` 이름에 맞는 3건을 선택해 모두 통과했다. 관련 없는 검증을 성공으로 세지 않았다.

### 실제 100건 프록시 결과

| 시나리오 | 실제 관측 | 결과 |
|---|---|---|
| 100건 승인 | 서버 27.008초, 화면 응답 확인 27.046초 | 100건 성공, POST 1회 |
| 100건 거절 | 연결 종료 29.600초, 첫 상태 확인 32.638초, 서버 완료 37.014초 | 계속 처리 후 100건 거절 확인, 원래 성공 집계로 오인하지 않음 |
| 브라우저 취소 없이 프록시 제한 확인 | 프록시 연결 종료 30.010초, 서버 완료 37.134초 | 서버의 100건 처리 보존 |

외부 응답과 오류·지연을 제어하는 일반 검증의 범위를 실제 온통청년 호출과 구분했다. API/DB와 관리자 검증은 별도 DB 및 스키마를 사용한다. 관리자 웹은 실제 NestJS와 원래 웹 소스로 빌드한 Next.js 프록시 및 정상 로그인을 연결했다. 일부 화면 오류·시계·탭 상태는 기존 브라우저 주입을 사용한다. 공개 웹 회귀는 기존 개발 웹과 API의 실제 읽기 흐름을 사용하며 오류·경계 표시만 응답을 대체한다.

### 초기 실패와 수정 및 재실행

1. 기본 브라우저 경로가 설치된 실행 파일과 달라 최초 준비가 실패했다. 새 패키지 설치 없이 기존 Chromium 1248의 실행 파일을 명시했다.
2. API 전체 실행과 여러 웹 빌드·브라우저 및 타입 검사를 겹쳐 실행한 초기에는 4GB 실행 환경에서 스왑까지 사용하며 프록시 준비와 화면 대기가 시간 초과됐다. 초기 API 실행은 중단하고 직접 생성한 DB를 제거했다. API를 15개 묶음으로 순차 실행한 결과 99개 파일 2,986건이 통과했다. 초기 공개 회귀는 59건 통과와 6건 시간 초과였으며 해당 6건만 순차 재실행해 모두 통과했다. 준비 시간 초과였던 관리자 회귀도 순차 재실행했다. 서비스 대기 제한이나 기대값은 변경하지 않았다.
3. 순차 수집 화면 실행은 46건 통과, 1건 실패와 실제 외부 호출 1건 제외였다. 실패는 42건 페이지 검증의 합성 기록 준비에서 발생한 `CHK_ingestion_runs_times` 위반이다. 시작 시각 `17:41:41.309461`에 비해 JavaScript로 읽은 수집 시각이 `17:41:41.309`로 잘려 앞서 있었다. 실제 수집이나 화면 진입 전에 난 오류다. 테스트 준비에서 실제 DB 시간을 2ms 진행시킨 뒤 원래 시각 조회를 수행하도록 수정했다. DB 제약조건과 제품 코드는 그대로 유지하고 같은 42건 페이지·주소·선택 흐름 및 정상·실패 집계 3건을 재검증해 모두 통과했다.

증거 위치:

- 타입·빌드: `/tmp/mvp3-step32-typecheck.log`, `/tmp/mvp3-step32-api-build.log`, `/tmp/mvp3-step32-api-typecheck-final.log`
- API 최종: `/tmp/mvp3-step32-api-sequential.log`, `/tmp/mvp3-step32-api-sequential-results.json`, `/tmp/mvp3-step32-api-group-1.json`~`15.json`
- 성능: `/tmp/mvp3-step32-performance.json`
- 관리자 최종 구성: `/tmp/mvp3-step32-web-final.log`의 개별 검수·응답 유실 7건, `/tmp/mvp3-step32-web-resume.log`, `/tmp/mvp3-step32-web-fixture.log`
- 공개 최종 구성: `/tmp/mvp3-step32-public-web-final.log`, `/tmp/mvp3-step32-public-web-retry.log`
- 중복 제외 집계: `/tmp/mvp3-step32-final-verification.json`
- 초기 실패: `/tmp/mvp3-step32-regression.log`, `/tmp/mvp3-step32-web.log`, `/tmp/mvp3-step32-public-web.log`
- DB 보존·정리: `/tmp/mvp3-step32-before.json`, `/tmp/mvp3-step32-after.json`, 각 실행기의 `*-cleanup.json`

## 4. DB 상태 변화

실제 교착 2건의 HTTP 응답, 트랜잭션 ID와 DB 행은 `/tmp/mvp3-step32-deadlock-batch-approve.json`, `/tmp/mvp3-step32-deadlock-batch-reject.json`에 보관했다. 두 테스트 모두 원본과 후보 및 공개본을 실제 수집 저장 경로로 준비했다.

실행한 조회(검증 전용 스키마는 매번 다른 UUID):

```sql
SELECT pid FROM pg_stat_activity
 WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))
   AND wait_event_type = 'Lock' AND query LIKE '%policy_reviews%FOR UPDATE%';
SELECT txid_current()::text AS id;
```

원본·후보·공개본은 `state()`에서 실제 테스트 스키마의 다음 저장소 호출로 읽었다.

```ts
connection.getRepository(SourcePolicy).find({ order: { id: 'ASC' } })
connection.getRepository(PolicyReview).find({ order: { id: 'ASC' } })
connection.getRepository(Policy).find({ order: { id: 'ASC' } })
```

아래는 교착이 난 첫 후보의 전후 상태와 다음 후보까지의 결과다.

| 경로 | 실제 DB 오류 | 첫 시도 / 재시도 / 뒤 후보 트랜잭션 ID | 요청 전 → 후 | 집계 |
|---|---|---|---|---|
| 일괄 승인 | 40P01 | 66478 / 66479 / 66480 | PENDING 2건 → APPROVED 2건 | success=2, 나머지 0 |
| 일괄 거절 | 40P01 | 66487 / 66488 / 66489 | PENDING 2건 → REJECTED 2건 | success=2, 나머지 0 |

실제 검수 행(총 4행):

| id (검수 ID) | status (처리 상태) | reviewed_by (처리자, 합성 계정) |
|---|---|---|
| 77413d37-9880-4825-87f1-dea330d4cabc | APPROVED | test-reviewer |
| f66b6739-9892-485b-9943-3f4af1842f8f | APPROVED | test-reviewer |
| 5ddb6a97-f1f4-41d4-92c3-255e098dc58a | REJECTED | test-reviewer |
| 6993a7d4-c374-4734-9451-d92bce8c57b5 | REJECTED | test-reviewer |

두 경우 모두 원본 2행 전체가 전후 동일하고 공개 UUID 2개가 유지됐다. 거절은 공개 행 전체가 동일했다. 첫 HTTP 트랜잭션은 ROLLBACK을 실행하고 COMMIT은 실행하지 않았으며 연결을 반환했다. 재시도와 뒤 후보는 서로 다른 실제 트랜잭션으로 확정됐다.

개발 DB는 순차 회귀 전후에 다음 읽기 전용 조회로 건수와 각 행 전체의 해시를 비교했다. 지역 테이블의 정렬 키만 `code`를 사용한다. 실행기는 실제 테이블 이름을 고정 목록에서 선택한다.

```sql
SELECT count(*)::int AS count,
       md5(coalesce(string_agg(md5(row_to_json(t)::text), '' ORDER BY id), '')) AS digest
  FROM policies t;
SELECT datname FROM pg_database WHERE datname LIKE 'mvp3_step32_%' ORDER BY datname;
SELECT datname, state FROM pg_stat_activity
 WHERE datname LIKE 'mvp3_step32_%' ORDER BY datname;
```

| 테이블 | 한글 설명 | 변경 전 | 변경 후 | 전체 행 해시 |
|---|---|---:|---:|---|
| policies | 공개 정책 | 3,391 | 3,391 | 동일 |
| source_policies | 수집 원본 | 3,963 | 3,963 | 동일 |
| policy_reviews | 검수 후보와 이력 | 1,056 | 1,056 | 동일 |
| ingestion_runs | 수집 실행 | 0 | 0 | 동일 |
| regions | 지역 | 537 | 537 | 동일 |

테스트 실행기가 생성한 DB는 종료 후 제거했고 이름별 재조회가 모두 0행이다. 최종 `mvp3_step32_%`의 DB와 접속 세션도 각각 0개다. 기존 보존 DB와 개발 환경에 쓰기·초기화·Migration을 수행하지 않았다. 기존 웹·API·DB 컨테이너는 최종 `docker compose ps`에서 모두 healthy(정상)였다.

## 5. 입출력 타입과 실제 예시

계약 변경 없음. `packages/shared/src/admin.ts`의 기존 타입:

```ts
export interface BatchReviewResponse {
  items: BatchReviewResult[];
  summary: {
    total: number; success: number; conflict: number;
    failed: number; unknown: number;
  };
}
```

| 필드 | 타입 | 한글 설명 | 실제 값 |
|---|---|---|---|
| items[].id | string | 요청 후보 식별자 | 77413d37-9880-4825-87f1-dea330d4cabc |
| items[].outcome | 결과 구분 문자열 | 원래 HTTP 요청의 확정 결과 | SUCCESS |
| summary | 집계 객체 | 전체와 네 결과 건수 | total=2, success=2, 나머지 0 |

실제 승인 요청은 두 후보의 `id`, `contentHash`와 `baseContentHash`를 전송했다. 해시까지 포함한 실제 본문은 위 교착 증거 파일의 `input`에 보관했다.

## 6. API 호출 결과

API 변경 없음. 기존 인증 쿠키와 Origin(요청 출처)을 지정한 `post()`로 다음 두 진입점을 호출했다.

| HTTP 요청 | 결과 | SPEC 4.2와 대조 |
|---|---|---|
| POST /api/v1/admin/reviews/batch-approve | 200, 실제 교착 후 성공 2건 | 롤백 확정 후 1회 재시도와 뒤 후보 처리 일치 |
| POST /api/v1/admin/reviews/batch-reject | 200, 실제 교착 후 성공 2건 | 공개 보존과 공통 사유 처리 일치 |

실제 승인 응답 핵심 필드:

```json
{
  "items": [
    {"id":"77413d37-9880-4825-87f1-dea330d4cabc","outcome":"SUCCESS"},
    {"id":"f66b6739-9892-485b-9943-3f4af1842f8f","outcome":"SUCCESS"}
  ],
  "summary":{"total":2,"success":2,"conflict":0,"failed":0,"unknown":0}
}
```

`items[].result`는 위 예시에서 생략했다. 실제 응답과 확정 시각, 공개 UUID는 증거 JSON에 있다. 오류 응답은 계약을 바꾸지 않은 이번 Step에서 새로 정의하지 않았다. 기존 인증·Origin·형식·해시 오류의 HTTP 검증도 전체 API 회귀에 포함해 통과했다.

## 7. 화면 확인

화면 변경 없음. 기존 웹 회귀를 완료했고 최종 연결 화면 인수는 Step 33에서 한다. 개발 웹 컨테이너는 그대로 유지하며 `http://localhost:3000`에서 접근할 수 있다.

| 화면 | 실제 캡처 경로 | 확인 내용 |
|---|---|---|
| 혼합 42건 목록과 과거 상세 | `/tmp/step27-list-desktop.png` | 실제 API의 20/50/100건, 선택 주소와 현재 상태 유지 |
| 수집 실행 상세 | `/tmp/mvp3-step26-success.png` | 정상 실행, 마지막 정상 시각과 7개 집계 |
| 수집 실패 집계 | `/tmp/mvp3-step26-mobile.png` | 확정 반영과 실패 구분, 작은 화면 정보 배치 |

마지막 3건 재검증의 실제 42건 응답과 선택한 ID는 `/tmp/step27-list-evidence.json`에 있다. 화면 캡처가 기존 경로를 재사용한다는 점을 함께 기록한다.

## 8. 남은 문제와 미검증 범위

- Step 32 범위의 미해결 실패는 없다. 당시 PLAN의 Step 32 두 항목만 완료로 표시했다. T3-47과 후속 연결 인수·전환은 당시 미실행이었으며, 후속 Step 33~35 완료 근거는 현재 대응표에 연결했다. 전체 MVP3 완료는 [Step 35](step-35.md)에서 판정했다.
- Step 32 종료 시점에는 Step 33~35가 미실행이었다. 후속 [Step 33 연결 웹 인수](step-33.md)와 [Step 34 실제 복원·전환 재현](step-34.md)은 완료됐고, [Step 35의 대상 환경 전환·첫 수집·전체 최종 판정](step-35.md)도 완료됐다.
- 이번 Step에서 실시간 온통청년 재수집은 미실행이다. Step 30~31의 실제 실행 근거와 이번 고정 외부 응답 회귀를 구분한다.
- 제품 코드, API 계약, DB 스키마, 패키지, 환경 파일과 SPEC 변경 없음. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `test(mvp3-step32): 전체 회귀와 검증 대응표 및 실제 교착 검증 보완`
