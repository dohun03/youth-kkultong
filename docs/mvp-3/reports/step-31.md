# MVP 3 Step 31 검증 리포트

- 작성 시각: 2026-11-30 16:51 KST(한국 표준시)
- Step 목표: 웹, CLI(명령줄 실행), Cron(예약 실행)의 경쟁과 재시작에서도 실제 잠금, 실행 기록과 정책 반영이 일치하는지 확인
- 실행 환경: Node.js 24.18.0, PostgreSQL 17.11, 빌드된 NestJS API 및 독립 CLI, 실제 Next.js 프록시

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN 완료 조건 | 2개 모두 충족, SPEC 6장과 8.3절의 통합 흐름 확인 |
| 테스트 | 신규 통합 25건, 실제 외부 연동 1건, 관련 회귀 267건, 총 293건 통과 |
| DB 상태 변화 | 반영 전 중단은 미반영, 반영 후 중단은 집계 보존, 재수집 후보 중복 없음 |
| API 호출 | 실제 프록시에서 접수 202, 동일 요청 200, 중복 409, DB 장애 503과 복구 200 |
| 실제 외부 수집 | WEB, CLI, CRON 모두 SUCCESS/COMMITTED, 최종 원본 3,997건, 검수 3,997건, 공개 0건 |
| 미검증 범위 | 물리 전원 차단, 실제 04시까지 대기, 최종 브라우저 인수 및 운영 전환은 이번 범위 밖 |

착수 시 Step 30 완료와 PLAN, SPEC, 실제 코드의 일치를 확인했다. 이번 단계에서 제품 코드의 결함이나 설계 충돌은 발견하지 않았으며 테스트 3개 파일과 완료 문서만 추가 또는 갱신했다.

## 1. 동작 흐름

```mermaid
flowchart TD
  W[웹: 로그인과 Next.js 프록시] --> L{같은 DB 세션 잠금}
  C[독립 CLI] --> L
  S[등록된 예약 타이머] --> L
  L -- 중복 --> D[웹 409 / CLI 2 / 예약 중복 로그]
  L -- 획득 --> A[이전 기록 정리와 접수 확정]
  A --> E[외부 수집과 변환]
  E --> T[원본과 후보 및 실행 증거를 같은 트랜잭션으로 저장]
  T --> F[종료 행 잠금 → 수집 잠금 반환 → 종료 확정]
  A --> K[프로세스 강제 종료]
  T --> K
  K --> R{HTTP 재시작과 실제 잠금 확인}
  R -- CLI가 소유 중 --> P[현재 실행 유지]
  R -- 잠금 획득 가능 --> I[INTERRUPTED와 실제 반영 여부 확정]
```

세 경로는 같은 Advisory Lock(세션 간 배타 잠금) 키 `202610180001`을 사용한다. 종료와 새 접수가 겹치면 새 요청은 이전 실행의 행 잠금 해제 후 최종 상태를 다시 읽는다. 저장 전 강제 종료는 PostgreSQL의 미확정 트랜잭션 종료를 확인한 뒤 미반영으로 판정한다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 실제 검증 | 결과 |
|---|---|---|---|
| 6.2, T3-28~31, T3-50 | 비동기 접수, 원래 요청과 현재 실행 구분, 세 경로 경쟁 | 프록시와 독립 프로세스의 6개 선점 순서, 접수 응답 소켓 종료 뒤 CLI/CRON 실행 중 원래 ID 재조회 | 통과 |
| 6.2, T3-29, T3-32 | 접수 COMMIT(트랜잭션 확정) 전후 중복, 기록 실패와 응답 유실 | admin-ingestion-start.integration의 실제 DB 및 HTTP 검증 | 통과 |
| 6.3, T3-33~34 | 정책과 실행 증거의 원자성, DB와 로그 ID 대응 | 세 경로 실제 외부 수집, 실행 증거 쓰기 실패 시 전체 롤백 회귀 | 통과 |
| 6.1, T3-35 | 단계별 업무 실패와 집계 구분 | ingestion-run 및 ingestion-failure 통합 회귀 | 통과 |
| 6.3~6.6, T3-36~37 | COMMIT 응답 유실, 무응답, 로그와 자원 정리 실패 | 실제 DB 연결 종료, 지연 및 경계 오류를 주입한 기존 회귀 | 통과 |
| 6.5, T3-38~39 | 저장 전후 강제 종료와 부팅 시 기록 정리 | WEB/CLI/CRON 각각 ACCEPTED, API, BEFORE_COMMIT, AFTER_COMMIT의 12개 조합 | 통과 |
| 6.5, T3-40~41 | 살아 있는 CLI와 실제 소유 세션 비교 | API SIGKILL(즉시 강제 종료)와 새 HTTP 프로세스 부팅, PID와 backend_start 대조 및 불일치 회귀 | 통과 |
| 6.4, T3-42 | 종료와 접수 및 기록 정리 경쟁 | 실제 행 잠금 대기 관측, POST/상태 조회 경쟁, 종료 로그 지연 중 새 접수, 종료 제한 회귀 | 통과 |
| 6.5, T3-43 | DB 확인 불가와 회복 | 격리 DB 접속 차단 및 해당 DB 세션 종료 → 실제 프록시 503 → 재허용 후 기존 정상 실행 복원 | 통과 |

버튼, sessionStorage(탭별 저장소), 새로고침과 인증 화면의 동작은 [Step 30](step-30.md)의 브라우저 검증 근거를 유지한다. 이번 단계에서는 해당 흐름의 서버와 프로세스 간 통합을 검증했다. T3 전체 최종 인수 판정은 Step 32~35에 남긴다.

## 3. 테스트 결과

실행 명령 (프로젝트 루트):

```bash
npm run build --workspace apps/api
npm run typecheck
node --test --test-concurrency=1 apps/api/test/ingestion-paths.live.mjs
STEP31_EVIDENCE_PATH=/tmp/mvp3-step31-db-outage.json node --test --test-concurrency=1 --test-name-pattern='격리 DB 접속 중단' apps/api/test/ingestion-paths.live.mjs
STEP31_REAL=1 node --test --test-concurrency=1 --test-name-pattern='실제 온통청년' apps/api/test/ingestion-paths.live.mjs
node /tmp/mvp3-step31-regression.cjs
node --check apps/api/test/ingestion-paths.live.mjs
node --check apps/api/test/fixtures/ingestion-paths.preload.cjs
node --check apps/api/test/fixtures/ingestion-paths-api.cjs
git diff --check
```

회귀 실행기는 별도 빈 DB를 생성하고 실제 접속 DB 이름을 대조한 뒤 다음 명령을 자식 프로세스로 실행했다. 아래 `DATABASE_URL`은 실행기가 메모리로 전달한 격리 DB 주소이며 비밀값은 기재하지 않는다.

```bash
npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-start.integration.spec.ts test/admin-ingestion.integration.spec.ts test/admin-ingestion-contract.spec.ts test/ingestion-run.spec.ts test/ingestion-run.integration.spec.ts test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-recovery.spec.ts test/ingestion-recovery.integration.spec.ts test/ingestion-success.integration.spec.ts test/ingestion-failure.integration.spec.ts test/ingestion-cli-process.integration.spec.ts test/import-policies.spec.ts test/import-policies.integration.spec.ts test/policy-schedule.spec.ts test/policy-schedule.integration.spec.ts test/request-protection.spec.ts test/admin-access.spec.ts --json --outputFile=/tmp/mvp3-step31-regression-results.json
```

| 테스트 | 종류 | 결과 |
|---|---|---|
| 세 경로 선점 순서 | 실제 프록시/HTTP/CLI/예약/DB 통합 | 6건 통과 |
| 세 경로의 네 경계 강제 종료 | 실제 프로세스와 DB 통합 | 12건 통과 |
| API 재시작 중 CLI 유지 | 실제 프로세스 통합 | 1건 통과 |
| 응답 유실 뒤 CLI/CRON 중 원래 요청 재확인 | 실제 프록시 연결 종료와 통합 | 2건 통과 |
| 종료 행 잠금과 접수/조회 및 로그 지연 경쟁 | 실제 DB 잠금 통합 | 3건 통과 |
| 격리 DB 접속 중단과 회복 | 실제 장애 통합 | 1건 통과 |
| 실제 온통청년 WEB → CLI → CRON | 실제 외부 연동 | 1건 통과 |
| 기존 접수, 실행, 복구, CLI와 예약 등 18개 묶음 | 단위 및 통합 | 267건 통과 |
| 타입, API 빌드, 신규 JS 구문과 공백 | 정적 검사 | 통과 |

첫 신규 실행의 22건과 DB 장애 단독 1건도 통과했고, 응답 유실 2건을 추가한 최종 신규 실행은 25건 모두 통과했다. 중복 실행 횟수는 총계에 합산하지 않았다. 기존 회귀는 113.604초, 실패 0건이었다. 제품 코드나 테스트 기대값을 낮춘 수정은 없다.

일반 통합에서는 온통청년 응답을 정책 2건의 고정 자료로 대체하고 지정된 경계에서 원래 구현을 대기시켰다. 저장, 잠금, 인증, 프록시와 실행 기록은 실제 구현이다. 실제 외부 연동에서는 대체 응답 없이 기존 페이지 크기 50과 요청 간격 3초로 세 경로를 각각 완주했다. 예약 검증은 등록된 Cron 작업의 시각만 앞당겨 실제 타이머를 실행했다. 원래 `0 0 4 * * *`, `Asia/Seoul` 등록도 확인했다.

세 경로 선점 결과 (건수 순서: 실행 / 원본 / 검수 / 공개):

| 시도 순서 | 수집한 경로 | 최종 건수 | 결과 |
|---|---|---|---|
| WEB → CLI → CRON | WEB | 1 / 2 / 2 / 0 | 통과 |
| WEB → CRON → CLI | WEB | 1 / 2 / 2 / 0 | 통과 |
| CLI → WEB → CRON | CLI | 1 / 2 / 2 / 0 | 통과 |
| CLI → CRON → WEB | CLI | 1 / 2 / 2 / 0 | 통과 |
| CRON → WEB → CLI | CRON | 1 / 2 / 2 / 0 | 통과 |
| CRON → CLI → WEB | CRON | 1 / 2 / 2 / 0 | 통과 |

중복 CLI의 종료 코드는 2, 정상 CLI는 0이었다. 중복 시도는 파일에 ALREADY_RUNNING을 남겼고 대응하는 실행 테이블 행은 없었다. 수집을 수행한 실행은 응답, DB 행과 모든 해당 파일 이벤트에서 같은 runId를 사용했다.

증거 위치:

- `/tmp/mvp3-step31-paths-final.log`, `/tmp/mvp3-step31-paths.json`
- `/tmp/mvp3-step31-real.log`, `/tmp/mvp3-step31-real.json`
- `/tmp/mvp3-step31-regression.log`, `/tmp/mvp3-step31-regression-results.json`, `/tmp/mvp3-step31-http-evidence.json`
- `/tmp/mvp3-step31-db-outage.log`, `/tmp/mvp3-step31-db-outage.json`
- `/tmp/mvp3-step31-typecheck.log`, `/tmp/mvp3-step31-api-build.log`
- `/tmp/mvp3-step31-final-readback.json`: Step 31 DB와 세션 각각 0개, 개발 DB 최종 건수
- 일반 통합 로그: `/tmp/mvp3-step31-GGj3TF`
- 실제 외부 연동 로그: `/tmp/mvp3-step31-EFZi8A`

## 4. DB 상태 변화

일반 통합 DB는 `mvp3_step31_1572964bc9234dfaa0f2518b59e5643c`, 실제 외부 연동 DB는 `mvp3_step31_0780da8f209f441988f381f11ef97cc3`다. 실행기가 직접 생성했고 `current_database()`가 생성 이름과 일치하며 개발 DB와 다름을 확인한 뒤 초기화했다. 종료 후 해당 DB와 회귀용 DB를 삭제하고 이름으로 다시 조회해 각각 0행을 확인했다. 최종 `pg_database`와 `pg_stat_activity`의 `mvp3_step31_%` 조회도 모두 0행이었다. 파일 로그와 JSON 증거는 위 임시 경로에 보존했다.

실행한 SELECT(조회):

```sql
SELECT current_database() AS database;
SELECT (SELECT count(*)::int FROM ingestion_runs) AS runs,
       (SELECT count(*)::int FROM source_policies) AS sources,
       (SELECT count(*)::int FROM policy_reviews) AS reviews,
       (SELECT count(*)::int FROM policies) AS public;
SELECT id, trigger, request_id, status, commit_outcome, result, failures
  FROM ingestion_runs ORDER BY accepted_at LIMIT 5;
SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5;
SELECT id, status, raw_snapshot->>'plcyNm' AS title
  FROM policy_reviews ORDER BY id LIMIT 5;
```

강제 종료 전후 (웹 예시, CLI와 CRON도 같은 결과):

| 실행 ID | 강제 종료 전 상태 | HTTP 부팅 뒤 상태 | DB 반영 | 집계 |
|---|---|---|---|---|
| 2a78af18-b472-4db1-b31c-50c41139fbb5 | RUNNING / UNKNOWN | INTERRUPTED | NOT_COMMITTED | NULL |
| 7f840a6e-6184-4a9d-a582-4162464b1779 | RUNNING / COMMITTED | INTERRUPTED | COMMITTED | 신규 2건 보존 |

저장 전 중단 뒤 새 수집은 후보 2건을 생성했다. 저장 후 중단 뒤 새 수집은 신규 후보 0건이며 기존 후보 2건을 보존했다. INTERRUPTED의 finishedAt은 NULL, 실패 원인은 RUN_STATE/PROCESS_INTERRUPTED였고 마지막 정상 실행으로 포함되지 않았다. UNKNOWN은 저장 중 반영 여부를 확인하기 전 실제 상태 응답에서도 관찰했다.

실제 외부 수집의 실행 테이블 행:

| id (실행 ID) | trigger (실행 경로) | status (실행 결과) | commit_outcome (DB 반영) | NEW (신규) | CHANGED (변경) | UNCHANGED (동일) | MISSING (누락) |
|---|---|---|---|---:|---:|---:|---:|
| c4b424a1-04e9-4ed2-942b-4292f134c80b | WEB | SUCCESS | COMMITTED | 3997 | 0 | 0 | 0 |
| c2645a5e-3c84-42d4-a464-c26d57cfba79 | CLI | SUCCESS | COMMITTED | 0 | 0 | 3997 | 0 |
| 0fb16c40-2f26-4b58-8f23-56172000e9b6 | CRON | SUCCESS | COMMITTED | 0 | 0 | 3997 | 0 |

실제 원본 테이블 행:

| external_id (외부 정책 ID) | title (정책명) |
|---|---|
| 20240109005400100001 | 신생아 특례 구입·전세대출 |
| 20240109005400100002 | 청년전용 저리대출상품 운영 |
| 20240109005400100003 | 주거안정월세대출 |
| 20240109005400100004 | 신혼부부 전용 전세자금 |
| 20240109005400100005 | 청년전용 보증부 월세대출 |

실제 검수 테이블 행:

| id (검수 ID) | status (검수 상태) | title (정책명) |
|---|---|---|
| 002b292a-ef7e-44fd-bf29-89a0fe5fb1a1 | PENDING | [7월 마감] 2026년 구직청년 자격증 취득지원 사업(8월 3일 10시 접수 예정) |
| 002ee34b-e57c-4c62-8093-8ea9b4ebb091 | PENDING | 서귀포시 취업준비 청년 자격증 등 응시료 지원사업 |
| 003181c4-c787-4226-aad0-baf5f5ffc29b | PENDING | 신산업 분야 청년창업기업 세제 지원 |
| 0050db26-e2c4-45eb-954e-540f65d0e1fb | PENDING | 직무능력은행제 |
| 0051c982-70a9-4964-842f-c90371a93328 | PENDING | 청년 커뮤니티 활성화 지원 |

공개 정책은 0건이다. 개발 DB의 전후 조회는 모두 실행 0건, 원본 3,963건, 검수 1,056건, 공개 3,391건이었다. 개발 DB와 기존 보존 DB에는 쓰기나 세션 종료를 수행하지 않았다.

## 5. 입출력 타입과 실제 예시

기존 공용 타입을 사용하며 계약 변경은 없다.

```ts
export interface IngestionRunRequest { requestId: string }
export interface IngestionRunResponse { run: IngestionRunView }
```

| 필드 | 타입 | 한글 설명 |
|---|---|---|
| requestId | string | 웹 요청의 재확인 식별자 |
| run.id | string | 실제 수집 실행과 파일 로그의 공통 ID |
| run.commitOutcome | IngestionCommitOutcome | 확정 반영, 미반영 또는 확인 불가 |
| run.result | IngestionRunResult 또는 null | 원자적으로 저장한 확정 집계 |

실제 외부 수집 접수 입력:

```json
{
  "requestId": "dc82f58a-b217-4940-a563-3b7fa7b511bf"
}
```

해당 실행의 종료 조회:

```json
{
  "id": "c4b424a1-04e9-4ed2-942b-4292f134c80b",
  "trigger": "WEB",
  "status": "SUCCESS",
  "commitOutcome": "COMMITTED",
  "result": {
    "counts": {
      "NEW": 3997,
      "CHANGED": 0,
      "MISSING": 0,
      "UNCHANGED": 0
    },
    "reviewCreatedCount": 3997,
    "reviewSupersededCount": 0,
    "publicViewUpdatedCount": 0
  }
}
```

## 6. API 호출 결과

API 변경은 없으며 Step 목표에 따라 기존 계약의 실제 호출 결과를 기록한다. 모든 신규 웹 호출은 정상 로그인 후 Next.js 프록시의 `/api/v1/admin/ingestion`을 통과했다.

| 호출 | 명세 기준 | 실제 결과 |
|---|---|---|
| POST /runs | 새 접수 202, 완료 전 반환 | 일치, 외부 응답 대기 중 실행 ID 확인 |
| 같은 requestId POST /runs | 기존 실행 200 | 진행 중과 종료 뒤, 다른 CLI/CRON 진행 중에도 원래 실행 유지 |
| 다른 requestId POST /runs | 중복 409 | 실제 currentRunId 일치 |
| GET /status?requestId=... | 현재 실행과 원래 요청 별도 반환 | CLI/CRON 실행 중에도 이전 WEB 요청 결과 보존 |
| GET /runs/:id | 해당 실행 상세 | 과거 상세와 현재 실행 구분 |
| DB 접속 차단 중 GET /status | 확인 불가 503 | 503, idle이나 빈 목록으로 응답하지 않음 |
| DB 복구 후 GET /status | 실제 상태와 과거 결과 | 200, 기존 SUCCESS/COMMITTED 보존 |

실제 중복 오류:

```json
{
  "code": "INGESTION_ALREADY_RUNNING",
  "message": "수집이 이미 진행 중입니다. 원래 요청의 접수 여부를 다시 확인해 주세요.",
  "currentRunId": "bcb3c5a6-10e3-4103-9909-4be1d8df8b6f"
}
```

실제 DB 장애 응답:

```json
{
  "status": 503,
  "body": {
    "code": "SERVICE_UNAVAILABLE",
    "message": "DB에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요."
  }
}
```

## 7. 화면 확인

해당 없음. 화면 변경이 없어 개발 웹 컨테이너 재생성은 수행하지 않았다. 이번 검증은 별도 웹 빌드의 실제 프록시를 사용했고, 최종 브라우저 인수는 Step 33에 남긴다.

## 8. 남은 문제와 미검증 범위

- Step 31 범위의 미해결 실패는 없다. PLAN의 두 완료 항목만 갱신했다.
- 실제 DB 접속 장애와 프로세스 SIGKILL은 재현했다. 물리 전원 차단과 저장장치 장애는 재현하지 않았다.
- 예약 작업은 원래 04시 등록을 확인하고 테스트용 예약 시각에 실제 타이머를 실행했다. 실제 04시까지 기다리는 검증은 수행하지 않았다.
- 전체 서비스 회귀 및 T3 전체 대응표는 Step 32, 최종 화면 인수는 Step 33, 백업 복원과 운영 전환은 Step 34~35 범위다.
- 제품 기능, API 계약, DB 스키마, Migration(스키마 변경 기록), 모듈 책임, 패키지와 환경 파일은 변경하지 않았다. SPEC 변경이 없어 SPEC_SUMMARY는 유지했다.
- 신규 파일은 수집 프로세스 통합 검증과 그 전용 실행 준비 자료로 `apps/api/test/` 및 `fixtures/`에 배치했다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `test(mvp3-step31): 세 수집 경로 경쟁과 재시작 통합 검증`

핵심 코드 읽는 순서:

1. `ingestion-paths.live.mjs`: 선점 순서와 강제 종료 조합, 요청 재확인, 실제 잠금 및 DB/로그 대조.
2. `ingestion-paths.preload.cjs`: 원래 구현을 유지하는 외부 응답 제어와 경계 대기, 실제 연동 분리.
3. `ingestion-paths-api.cjs`: 실제 HTTP 부팅과 원래 등록된 예약 타이머 실행.
