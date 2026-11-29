# MVP 3 Step 29 검증 리포트

- 작성 시각: 2026-11-28 17:40 (한국 시각)
- Step 목표: 웹은 수집 접수 응답을 먼저 받고 서버는 기존 공통 수집을 계속 수행
- 실행 환경: Node.js 24.18.0, PostgreSQL 17.11, 실제 HTTP 앱과 별도 검증 DB 및 Docker Compose 개발 API

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 이번 Step의 확인 항목 8개 중 8개 충족 |
| 테스트 | 관련 18개 묶음 267건 통과, 마지막 중복 경로 정리 후 신규 HTTP 21건 재통과 |
| DB 상태 변화 | 실제 외부 수집의 새 DB: 실행 1건, 원본 3,997건과 검수 대기 3,997건, 공개 0건 |
| API 호출 | 신규 202, 동일 요청 200, 실행 중 다른 요청 409, 인증 401, 출처 403, 입력 400, 본문 413/415, 접수 오류 503 |
| 개발 환경 | API 재빌드와 재생성 완료, 직접 API와 기존 웹 프록시의 상태 확인 200 및 인증 없는 POST 401 |
| 미검증 범위 | 시작 버튼과 미확정 요청 보관은 Step 30, 세 수집 경로 전체 경쟁 및 강제 재시작은 Step 31 |

착수 시 Step 28의 웹 4개 파일과 PLAN, SUMMARY 및 리포트 변경이 남아 있었다. 기존 변경을 보존하고 이번 Step에서는 API 제품 소스 4개 파일, 신규 HTTP 통합 테스트와 결과 문서만 수정했다. PLAN, SPEC과 기존 공통 수집 흐름 사이에 승인 범위를 바꿀 충돌은 없었다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[POST: 쿠키 인증, Origin, JSON과 requestId 검사] --> B{같은 requestId 접수 존재}
  B -- 존재 --> C[200: 같은 실행 반환]
  B -- 없음 --> D{전용 연결의 수집 잠금 획득}
  D -- 실패 --> E{같은 requestId 재조회}
  E -- 존재 --> C
  E -- 없음 --> F[409: 현재 실행 ID 또는 NULL]
  D -- 성공 --> G[동일 요청 재확인, 이전 활성 기록 정리]
  G --> H[ACCEPTED INSERT의 자동 COMMIT 확인]
  H --> I[202: 실행 ID와 인증된 처리자 반환]
  I --> J[같은 서비스가 RUNNING, 외부 수집과 변환 수행]
  J --> K[정책 저장과 실행 반영 증거를 같은 트랜잭션으로 확정]
  K --> L[종료 행 잠금 아래 수집 연결 정리와 최종 상태 확정]
  H -- 오류 또는 무응답 --> M[원래 연결 폐기 후 새 연결로 요청 ID 확인]
  M --> N[접수 확인 시 종료 정리 후 기록 반환, 미확인 시 503]
```

수집 잠금은 접수부터 저장 종료까지 유지한다. 접수 신호와 전체 작업 Promise(비동기 작업의 완료 결과)를 분리하고 HTTP 요청 객체와 연결 상태를 작업에 전달하지 않는다. 브라우저 연결이 닫혀도 수집은 계속되며 작업 예외는 기존 실행 기록과 파일 로그 처리 후 안전한 진단으로 수렴한다. 접수 SQL의 응답을 잃어 원래 잠금 연결을 폐기한 작업은 외부 수집을 시작하지 않고 실패를 기록한다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 6.2, T3-28 | 장시간 수집 완료 전에 접수 확정과 202 반환 | 외부 응답 보류 HTTP 테스트, 실제 외부 수집 70ms 접수 | 통과 |
| 6.2, T3-29 | 동일 요청의 진행 중, 완료 후와 동시 요청은 같은 실행 확인 | HTTP 3개 동시 요청, 종료 후 재요청, 최초 조회 이후 경쟁 | 통과 |
| 6.2, T3-29~30 | COMMIT 전에는 일시적 409와 currentRunId=NULL, requestedRun=NULL | 실제 접수 트랜잭션을 COMMIT 직전 보류 | 통과 |
| 6.2, T3-32 | 접수 기록 실패, INSERT 응답 유실, SQL 무응답에서 확정 전 외부 호출 차단 | 실제 DB 기록 후 응답 차단과 지연 주입, pg_sleep | 통과 |
| 6.2 | HTTP 연결 종료 후에도 수집 지속 | 접수 COMMIT 전 TCP 연결 종료 후 상태 API와 최종 DB 확인 | 통과 |
| 7.1 | 신규 202, 기존 200, 중복 409와 실행 ID 응답 | 실제 로그인과 HTTP 응답, 최종 빌드의 별도 프로세스 재조회 | 통과 |
| 7장 보안 | 쿠키 인증, Origin, JSON, UUID 및 알 수 없는 필드 검증, no-store | 인증 4종, 출처 2종, 입력 5종과 본문 검증 | 통과 |
| 6.2, 6.3 | CLI와 예약 작업의 완료 대기 및 기존 저장 경계 유지 | 독립 CLI, 예약, 수집 성공/실패와 실행 기록 관련 회귀 | 통과 |

T3-28~30의 화면 동작과 요청 ID 보관 등 후속 Step의 범위까지 완료로 간주하지 않는다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
STEP29_EVIDENCE_PATH=/tmp/mvp3-step29-evidence.json npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-start.integration.spec.ts test/admin-ingestion.integration.spec.ts test/admin-ingestion-contract.spec.ts test/ingestion-run.spec.ts test/ingestion-run.integration.spec.ts test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-recovery.spec.ts test/ingestion-recovery.integration.spec.ts test/ingestion-success.integration.spec.ts test/ingestion-failure.integration.spec.ts test/ingestion-cli-process.integration.spec.ts test/import-policies.spec.ts test/import-policies.integration.spec.ts test/policy-schedule.spec.ts test/policy-schedule.integration.spec.ts test/request-protection.spec.ts test/admin-access.spec.ts
STEP29_EVIDENCE_PATH=/tmp/mvp3-step29-evidence.json npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-start.integration.spec.ts
node /tmp/mvp3-step29-live.cjs
node /tmp/mvp3-step29-live-recheck.cjs
git diff --check
```

| 테스트 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| admin-ingestion-start.integration.spec.ts | 비동기 접수, 중복, COMMIT 전 경쟁, 접수 오류와 연결 종료 | HTTP/DB 통합 | 21건 통과 |
| admin-ingestion.integration.spec.ts, admin-ingestion-contract.spec.ts | 기존 조회 HTTP와 공용 입력/출력 계약 | 통합/단위 | 통과 |
| ingestion-run, ingestion-runs, ingestion-recovery 관련 6개 묶음 | 진행, 종료, 반영 증거와 잠금 기반 복구 | 통합/단위 | 통과 |
| ingestion-success, ingestion-failure, ingestion-cli-process | 정책 저장과 실패, 별도 프로세스 CLI | 통합 | 통과 |
| import-policies, policy-schedule 관련 4개 묶음 | 기존 명령줄과 예약의 완료 대기, 종료 코드와 로그 | 통합/단위 | 통과 |
| request-protection, admin-access | 기존 요청 보호와 인증 범위 | 단위/통합 | 통과 |
| 최종 타입 검사, API 빌드와 공백 검사 | 전체 워크스페이스 타입 및 API 생성물 | 정적 검사/빌드 | 통과 |

관련 회귀의 최종 종료 코드는 0이며 결과는 18개 묶음, 267건 통과, 152.255초다. 중복 요청에 기존 연결을 재사용하고 중복 로그를 유지하도록 정리한 뒤 HTTP 21건을 최종 코드로 다시 실행해 5.305초, 종료 코드 0으로 통과했다. 같은 검증의 반복 건수를 합산하지 않았다.

신규 통합 테스트는 실제 HTTP 앱 생성, 로그인, PostgreSQL, 수집 및 정책 저장과 로그를 사용했다. 외부 온통청년 응답은 보류와 실패를 재현하는 모의 응답이다. 접수 SQL 무응답은 대기 상한을 테스트에서 200ms로 줄여 주입했고, 제품의 DB 응답 대기 상한 30초는 유지했다. 실제 pg_sleep 지연도 연결을 폐기해 후속 INSERT가 없는지 확인했다.

초기 샌드박스 실행은 DB 접속 EPERM으로 중단돼 권한 확장 후 재실행했다. 준비 코드의 로그인 시각과 너무 잦은 상태 조회 때문에 실제 호출 제한이 작동한 실패는 테스트 시각과 조회 간격을 수정했다. 접수 INSERT 응답 유실 후 상태 조회와 종료 정리가 겹친 실패는 제품에서 종료 정리를 마친 기록으로 응답하도록 수정했고 재검증했다. 요구사항이나 테스트 기대값을 낮추지 않았다.

전체 실행 로그와 상세 증거:

- `/tmp/mvp3-step29-regression.log`: 관련 267건 회귀
- `/tmp/mvp3-step29-final-http.log`: 최종 HTTP 21건
- `/tmp/mvp3-step29-evidence.json`: 모의 외부 응답을 사용한 실제 HTTP와 DB 관측값
- `/tmp/mvp3-step29-real-evidence.json`: 실제 외부 호출, 접수와 종료 응답, DB 및 파일 로그
- `/tmp/mvp3-step29-real-final-build.json`: 최종 빌드 별도 HTTP 프로세스의 200/409와 동일 실행 확인

## 4. DB 상태 변화

실제 외부 수집 DB: `mvp3_step29_real_f8379c2962154e39a97a528aaad91466`. 검증 앱은 종료했고 성공 자료는 후속 확인을 위해 보존했다. 새 검증 DB의 수집이며 기존 개발 정책을 재수집하지 않았다.

종료 뒤 `pg_database`와 `pg_stat_activity`에서 `mvp3_step29_%`를 조회해 이 성공 DB만 남았고 접속 세션은 0개임을 확인했다. 실제 수집의 파일 로그 84건은 모두 같은 실행 ID이며 마지막 이벤트는 80페이지, `RUN_FINISHED / SUCCESS / COMMITTED`다.

실행한 조회:

```sql
SELECT (SELECT count(*)::int FROM ingestion_runs) AS runs,
       (SELECT count(*)::int FROM source_policies) AS sources,
       (SELECT count(*)::int FROM policy_reviews) AS reviews,
       (SELECT count(*)::int FROM policies) AS public;
SELECT id, trigger, request_id, requested_by, status, stage, commit_outcome,
       result, failures, accepted_at, collected_at, finished_at
FROM ingestion_runs ORDER BY accepted_at;
SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5;
SELECT id, status, raw_snapshot->>'plcyNm' AS title
FROM policy_reviews ORDER BY id LIMIT 5;
```

| 시점 | runs (실행) | sources (원본) | reviews (검수) | public (공개) |
|---|---:|---:|---:|---:|
| 수집 전 | 0 | 0 | 0 | 0 |
| 수집 후 | 1 | 3997 | 3997 | 0 |

실행 테이블의 실제 행:

| id (실행 ID) | trigger (실행 방식) | status (결과) | commit_outcome (DB 반영) | result.counts.NEW (신규) |
|---|---|---|---|---:|
| 95c5bc6b-1d11-4e4a-ac43-7218b11179b1 | WEB | SUCCESS | COMMITTED | 3997 |

원본 테이블의 실제 SELECT 결과:

| external_id (외부 정책 ID) | title (정책명) |
|---|---|
| 20240109005400100001 | 신생아 특례 구입·전세대출 |
| 20240109005400100002 | 청년전용 저리대출상품 운영 |
| 20240109005400100003 | 주거안정월세대출 |
| 20240109005400100004 | 신혼부부 전용 전세자금 |
| 20240109005400100005 | 청년전용 보증부 월세대출 |

검수 테이블의 실제 SELECT 결과:

| id (검수 ID) | status (검수 상태) | title (원문 정책명) |
|---|---|---|
| 0003959e-5d3b-4c93-b3a9-30d6540a959e | PENDING | 서산시 청년의 날 행사 추진 |
| 00100a04-9811-48c1-b4b9-49b4a6a91b79 | PENDING | 충남 청년 로컬창업 생태계 구축  프로젝트 Y:LOCAL |
| 001c97f8-1d76-4b87-aa2d-79432043da08 | PENDING | 2026년 나만의 특별한 결혼식 지원사업 |
| 0023f528-af58-42bc-a633-c5d7f62a11df | PENDING | 영관군 청년명예부군수제 및 청년협의체 운영 |
| 003d20db-4fb6-41b9-9fa8-e1babc08b493 | PENDING | 2026년 성인진로상담 |

공개 테이블은 0건이다. 수집 결과가 검수 대기로 등록되고 공개 전 검수 경계를 유지했다.

개발 DB는 갱신 전후 실행 0건, 활성 실행 0건, 원본 3,963건, 검수 1,056건, 공개 3,391건으로 같았다. 신규 테스트의 격리 DB는 테스트 종료 시 제거했다. 스키마와 Migration(스키마 변경 기록)은 변경하지 않았다.

## 5. 입출력 타입과 실제 예시

공용 타입은 기존 정의를 그대로 사용한다.

```ts
/** 웹 수집 접수의 중복 방지 식별자 */
export interface IngestionRunRequest { requestId: string }

/** 접수와 상세 조회에서 공통으로 반환하는 실행 */
export interface IngestionRunResponse { run: IngestionRunView }
```

| 필드 | 타입 | 한글 설명 | 실제 값 예시 |
|---|---|---|---|
| requestId | string | 클라이언트 요청 중복 방지 UUID | 1ab00d21-3d73-4d0a-88ae-c2e9e952cc7f |
| run.id | string | DB 실행 기록과 파일 로그의 공통 실행 ID | 95c5bc6b-1d11-4e4a-ac43-7218b11179b1 |
| run.trigger | IngestionRunTrigger | 실행 방식 | WEB |
| run.requestedBy | string 또는 null | 쿠키 인증으로 확인한 처리자 | step29-live-reviewer (합성 계정) |
| run.status | IngestionRunStatus | 실행 결과 | ACCEPTED → SUCCESS |
| run.commitOutcome | IngestionCommitOutcome | 정책 저장의 DB 확정 여부 | NOT_COMMITTED → COMMITTED |
| run.result.counts.NEW | number | 확정 신규 건수 | 3997 |

실제 외부 수집의 입력:

```json
{
  "requestId": "1ab00d21-3d73-4d0a-88ae-c2e9e952cc7f"
}
```

실제 접수 출력:

```json
{
  "run": {
    "id": "95c5bc6b-1d11-4e4a-ac43-7218b11179b1",
    "source": "youthcenter",
    "trigger": "WEB",
    "requestId": "1ab00d21-3d73-4d0a-88ae-c2e9e952cc7f",
    "requestedBy": "step29-live-reviewer",
    "status": "ACCEPTED",
    "stage": "LOCK",
    "commitOutcome": "NOT_COMMITTED",
    "result": null,
    "failures": [],
    "acceptedAt": "2026-11-28T08:34:41.063Z",
    "startedAt": null,
    "collectedAt": null,
    "finishedAt": null,
    "updatedAt": "2026-11-28T08:34:41.063Z"
  }
}
```

## 6. API 호출 결과

실행한 HTTP 요청은 `/tmp/mvp3-step29-live.cjs`의 실제 로그인 후 fetch 호출이다. 키와 쿠키 값은 출력하지 않았다. 생성된 별도 포트의 API에 아래 요청을 보냈다.

```text
POST /api/v1/admin/ingestion/runs
Origin: http://localhost:3000
Content-Type: application/json
Cookie: ****
```

응답은 **202**, 수집 완료 전 **70ms**에 실행 ID를 받았다. 같은 요청은 수집 중 최종 빌드의 별도 HTTP 서버에서도 200으로 확인했다. 종료 후 같은 요청의 POST는 **200**, 상세 GET은 **200**였으며 실행은 계속 1건이다.

실제 외부 수집 종료 응답의 핵심 필드:

```json
{
  "run": {
    "id": "95c5bc6b-1d11-4e4a-ac43-7218b11179b1",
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
    },
    "failures": []
  }
}
```

| 항목 | 한글 설명 | SPEC 기준 | 실제 응답 | 일치 |
|---|---|---|---|---|
| 신규 접수 | 수집 완료 전 확정 접수 반환 | 202와 실행 ID | 202, 70ms, DB와 동일 ID | O |
| 같은 requestId | 수집과 이력의 중복 생성 방지 | 같은 실행 200 | 진행 중 및 종료 후 200, 실행 1건 | O |
| 다른 요청 | 실행 중 새 수집 차단 | 409와 currentRunId | 실제 수집 중 같은 실행 ID의 409 | O |
| COMMIT 전 같은 요청 | 아직 보이지 않는 접수 행을 구분 | 일시적 409, currentRunId=NULL | 실제 보류 트랜잭션에서 NULL, 이후 동일 ID 확인 | O |
| 접수 SQL 응답 유실 | 재조회로 원래 접수 확인 | 확인 전 외부 수집 보류 | FAILED/NOT_COMMITTED, 외부 호출 0건 | O |
| HTTP 연결 종료 | 응답 유실 후 서버 소유 작업 유지 | 접수와 수집 지속 | TCP 종료 후 SUCCESS/COMMITTED, 실행 1건 | O |

오류 응답의 실제 예시 (COMMIT 전 동일 요청):

```json
{
  "code": "INGESTION_ALREADY_RUNNING",
  "message": "수집이 이미 진행 중입니다. 원래 요청의 접수 여부를 다시 확인해 주세요.",
  "currentRunId": null
}
```

접수 INSERT 응답 유실 후 종료 기록의 실제 예시:

```json
{
  "id": "57a6ab01-5254-4ce6-a92a-a02dfc917cb6",
  "status": "FAILED",
  "commitOutcome": "NOT_COMMITTED",
  "failures": [
    {
      "stage": "RUN_STATE",
      "reason": "RECORD_WRITE_FAILED"
    }
  ]
}
```

개발 API 반영 명령:

```bash
docker compose -f compose.yaml -f compose.local.yaml up -d --build api
docker compose -f compose.yaml -f compose.local.yaml ps
docker compose -f compose.yaml -f compose.local.yaml exec -T api sha256sum /app/apps/api/dist/modules/ingestion/services/ingestion.service.js /app/apps/api/dist/modules/admin/controllers/admin-ingestion.controller.js
```

개발 API, DB와 기존 웹은 모두 healthy(정상 상태)였다. 로컬 빌드와 컨테이너의 수집 서비스 및 관리자 컨트롤러 파일 해시가 각각 일치했다. 직접 API 4000 포트와 기존 Next.js 프록시 3000 포트에서 상태 확인 200, 인증 없는 접수 POST 401과 no-store를 확인했다. 기존 한국 시각 04시 예약은 활성 상태였고 다음 실행은 2026-11-29 04:00으로 등록됐다. 반영 로그는 `/tmp/mvp3-step29-api-build.log`, 개발 환경 읽기 결과는 `/tmp/mvp3-step29-development-before.json`과 `/tmp/mvp3-step29-development-after.json`에 보관했다.

## 7. 화면 확인

해당 없음. 이번 Step은 API 접수이며 웹 화면은 변경하지 않았다. 기존 Step 28의 미커밋 웹 변경을 보존했다.

## 8. 남은 문제와 미검증 범위

- Step 29 범위의 미해결 기능 실패는 없다. 실시간 온통청년 호출도 SUCCESS/COMMITTED로 완료했다.
- 접수 오류와 응답 무응답은 주입으로 검증했다. 물리 DB 장애나 실제 운영 서버의 네트워크 단절은 재현하지 않았다.
- 시작 버튼, 접수 재확인과 sessionStorage(탭별 세션 저장소) 보관은 Step 30이다.
- 웹, CLI와 Cron의 모든 선점 순서와 프로세스 강제 종료/재시작 검증은 Step 31에 남았다. 기존 CLI와 예약의 관련 회귀는 이번에 통과했다.
- 성공 자료가 있는 별도 DB `mvp3_step29_real_f8379c2962154e39a97a528aaad91466`는 보존했고 기존 개발 자료와 사용자 보존 DB는 수정하지 않았다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `feat(mvp3-step29): 웹 수집 비동기 접수와 동일 요청 재확인 연결`

핵심 코드 읽는 순서:

1. `admin-ingestion.controller.ts`의 `start`: 입력 검증, 인증된 처리자 전달과 202/200 반환.
2. `ingestion.service.ts`의 `startWebRun` → `acceptRun` → `executeAcceptedRun`: 접수 신호와 전체 완료 분리, 중복 접수 및 응답 유실 정리.
3. `ingestion-runs.service.ts`의 `findByRequestId`, `toView` → `api-exception.filter.ts`: 확인된 행과 안전한 409 응답.
4. `admin-ingestion-start.integration.spec.ts`: 실제 HTTP·DB의 COMMIT 전 경쟁과 연결 종료 검증.


## 10. 사용자 승인 후 접수와 실행 책임 분리 (2026-11-28)

사용자가 가독성 개선 방향과 메서드 명칭을 검토하고 코드 수정을 승인했다. 같은 서비스 파일에서 다음 책임으로 나눴다.

| 메서드 | 한글 설명 | 연결 정리 책임 |
|---|---|---|
| startWebRun | 웹 접수 결과에 따라 202, 기존 200과 중복 409 반환 | 새 접수는 실행 함수가 종료까지 소유 |
| importPolicies | CLI와 예약 작업의 전체 실행 완료 대기 | 실행 함수가 종료까지 소유 |
| acceptRun | 기존 요청 확인, 잠금 획득, 이전 실행 정리와 접수 확정 | 중복과 접수 실패를 직접 정리 |
| executeAcceptedRun | 실행 시작, 수집과 정책 저장, 실패 판정 | 인계받은 동일 연결을 종료까지 유지 |
| finishAcceptedRun | 정상 실행과 응답 복구의 공통 종료 처리 | 미완료 트랜잭션, 종료 기록과 연결 정리 |

```text
웹: startWebRun → acceptRun → executeAcceptedRun 시작 → 접수 응답
CLI·예약: importPolicies → acceptRun → executeAcceptedRun 완료 대기
정상·실패 종료: finishAcceptedRun → 종료 행 잠금 아래 원래 연결 정리
```

접수용 new Promise와 accepted/duplicate 콜백을 제거했다. 내부 접수 결과는 새 실행, 이미 기록된 실행과 다른 실행 중의 세 경우를 구분한다. AcceptedRun에는 연결, 소유 세션과 진행 정보를 담아 동일 연결을 명시적으로 넘긴다. 접수 INSERT 응답을 잃고 연결을 폐기한 작업은 접수 단계에서 종료 정리를 마친 기록으로 반환한다.

제품 변경은 ingestion.service.ts와 이를 호출하는 관리자 컨트롤러이며, HTTP 테스트의 서비스 메서드 참조도 startWebRun으로 맞췄다. 수집 서비스는 리팩토링 직전 310줄에서 289줄이 됐다. 공용 API 계약, DB, 패키지와 모듈 관계는 유지했다. PLAN의 Step 29 완료 상태와 후속 Step 범위도 유지한다.

### 재검증 결과

- 전체 타입 검사, API 빌드와 공백 검사 통과.
- 같은 관련 회귀 18개 묶음 267건 재통과. 명령은 3절과 같은 테스트 목록이며 STEP29_EVIDENCE_PATH만 /tmp/step29-refactor-http-evidence.json으로 지정했다.
- 최종 웹 진입점의 HTTP 21건도 별도 재실행하여 통과. 테스트 이름과 기대값은 유지하고 메서드 참조만 변경했다.
- 실제 HTTP 로그인 후 새 웹 수집은 18ms에 202를 반환했다. 실시간 외부 수집은 SUCCESS/COMMITTED, 신규 원본과 검수 대기 각각 3,997건, 공개 0건이었다. 종료 후 동일 요청은 200, 실행은 1건이다.
- 실제 수집 실행 ID: `30ecafdb-388f-40b7-9072-03e297be5372`, 요청 ID: `af5625a6-751d-4c2c-b6bc-df0bfe8342f2`.
- 별도 성공 DB: `mvp3_step29_refactor_real_b6106616484146b9a54acca9513f7432`. 기존 개발 자료와 앞선 성공 보존 DB를 유지했다.

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
STEP29_EVIDENCE_PATH=/tmp/step29-refactor-http-evidence.json npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-start.integration.spec.ts
node /tmp/step29-refactor-live.cjs
```

실제 외부 호출과 DB 조회는 4절 및 6절과 같은 HTTP/SQL 흐름으로 실행했다.

| 시점 | runs (실행) | sources (원본) | reviews (검수) | public (공개) |
|---|---:|---:|---:|---:|
| 전 | 0 | 0 | 0 | 0 |
| 후 | 1 | 3997 | 3997 | 0 |

| id (실행 ID) | status (실행 상태) | commit_outcome (DB 반영) | result.counts.NEW (신규) |
|---|---|---|---:|
| 30ecafdb-388f-40b7-9072-03e297be5372 | SUCCESS | COMMITTED | 3997 |

접수 응답 유실과 HTTP 연결 종료 검증은 각각 실행 `7302022c-3068-4ddd-bf21-56fe22a4e2f1`의 FAILED/NOT_COMMITTED, `b9c6a943-d7e3-4670-9d7d-2ee67e2a69ae`의 SUCCESS/COMMITTED로 확인했다. 상세 행과 응답, 파일 로그는 아래 증거에 보관했다. 물리 DB 장애는 이번에도 실행하지 않았다.

- /tmp/step29-refactor-tests.log: 관련 267건 결과
- /tmp/step29-refactor-http.log: 최종 HTTP 21건 결과
- /tmp/step29-refactor-http-evidence.json: HTTP 및 DB 관측값
- /tmp/step29-refactor-real-evidence.json: 실시간 외부 호출과 실제 DB 및 파일 로그
- /tmp/step29-refactor-typecheck.log, /tmp/step29-refactor-build.log: 타입 검사와 빌드 결과

현재 핵심 코드 읽는 순서: startWebRun과 importPolicies → acceptRun → executeAcceptedRun → finishAcceptedRun.

개발 API도 새 이미지로 반영했다. 컨테이너와 로컬 수집 서비스 파일 해시는 `a80dcda69ea33cd243b8a6cccdb87d896f5141fbe856ae0323ec560daea7bc20`으로 일치한다. 직접 API와 기존 웹 프록시의 상태 확인은 각각 200, 인증 없는 POST는 각각 401이었다. 개발 DB의 실행 0건, 활성 실행 0건, 원본 3,963건, 검수 1,056건과 공개 3,391건이 전후 같았다. 반영 및 조회 증거는 `/tmp/step29-refactor-api-build.log`, `/tmp/step29-refactor-dev-before.json`과 `/tmp/step29-refactor-dev-after.json`에 보관했다.

추천 커밋: `refactor(mvp3-step29): 수집 접수와 실행 책임 분리`.
