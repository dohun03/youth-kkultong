# MVP 3 Step 25 검증 리포트

- 작성 시각: 2026-11-27 19:23 KST
- Step 목표: 현재 수집 상태, 실행 기록 목록과 선택 실행 상세를 관리자 GET API로 조회
- 실행 환경: Node.js 24.18.0, npm 11.16.0, PostgreSQL 17.11, Docker Compose 개발 API와 별도 검증 DB
- 시작 상태: Step 24와 후속 리팩토링 완료. PLAN, SPEC과 구현 사이에 승인 범위를 바꿀 충돌 없음. 기존 `step-24-refactor.md`의 사용자 수정 보존

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 아래 Step 25 범위 8개 항목 확인 |
| 테스트 | 관련 10개 묶음, 225건 중 225건 통과, 이 중 신규 HTTP 검증 38건 |
| DB 상태 변화 | 격리 DB에서 실제 CLI 실행과 부팅 시 실행 기록 정리 확인, 기존 실제 수집 DB의 실행 요약 조회 전후 일치 |
| API 호출 | 실제 로그인 후 세 GET 200, 잘못된 query 400, 미인증 401, 없는 실행 404, DB 장애 503 |
| 개발 반영 | 최신 API가 localhost:4000에서 정상 동작, 기존 한국 시간 04시 예약 활성 |
| 미검증 범위 | 이번 작업의 실시간 외부 재수집, 후속 Step의 웹 화면과 접수 POST |

## 1. 동작 흐름과 설계 이유

### 1.1 서버 시작과 조회 요청은 서로 다른 시작점

“HTTP 앱 생성”은 **API 서버 프로세스를 시작하면서 NestJS의 서버 객체, DB 연결과 서비스들을 준비하는 작업**이다. 브라우저에서 GET 요청을 보낼 때마다 서버를 새로 만드는 의미가 아니다. 실제 서버 시작 순서는 다음과 같다.

```mermaid
flowchart TD
  START[API 서버 프로세스 시작] --> APP[서버 객체와 DB 연결 및 서비스 준비]
  APP --> RECOVER[이전 수집이 남긴 실행 기록 점검과 상태 정리]
  RECOVER --> LISTEN[4000번 포트에서 요청 수신 시작]
```

코드에서는 `createApplication()`이 서버 객체를 준비하고 `IngestionRunsService.recover()`를 호출한다. 그 뒤 `bootstrap()`의 `app.listen()`이 요청 수신을 시작한다. 실행 기록 정리에 실패하면 경고를 남기고 서버를 시작하며, 이후 상태 조회에서 다시 확인한다.

기존 그림은 서버 시작과 요청 처리를 한 흐름에 합쳐, 요청 후 서버를 만드는 것처럼 오해하기 쉬웠다. 또한 부팅 때의 실행 기록 정리 뒤에도 GET 응답을 만드는 것처럼 연결했는데, 부팅에는 그런 응답 단계가 없다. 아래 그림부터는 **이미 실행 중인 서버가 요청을 받았을 때**의 흐름이다.

### 1.2 어떤 API를 호출했는지에 따라 처리 분리

세 API는 각각 다른 요청이다. 상태 조회 뒤 목록과 상세를 순서대로 실행한다는 의미가 아니다.

| 요청 경로 | 무엇을 알고 싶을 때 호출하는가 | 입력 검사 | 반환하는 내용 |
|---|---|---|---|
| `GET /api/v1/admin/ingestion/status` | 지금 수집 중인지, 마지막 정상 수집은 언제인지 | 선택 query `requestId`의 UUID 형식 | 실제 수집 중 여부, 현재 실행, 최근 실행, 마지막 정상 실행, 같은 requestId의 접수 기록 |
| `GET /api/v1/admin/ingestion/runs` | 과거 실행 기록을 페이지별로 보고 싶을 때 | query `page`, `limit`과 허용되지 않은 키 등 | 실행 기록 배열과 전체 건수 및 페이지 정보 |
| `GET /api/v1/admin/ingestion/runs/:id` | 특정 실행의 결과를 보고 싶을 때 | 경로의 `id`가 UUID인지 | 해당 실행 한 건. 없으면 404 |

```mermaid
flowchart TD
  REQUEST[실행 중인 서버가 GET 요청 수신] --> AUTH[관리자 인증 쿠키 확인]
  AUTH --> ROUTE{요청한 API 경로}
  ROUTE -- GET /api/v1/admin/ingestion/status --> STATUS[requestId 입력 검사]
  ROUTE -- GET /api/v1/admin/ingestion/runs --> LIST[page와 limit 입력 검사]
  ROUTE -- GET /api/v1/admin/ingestion/runs/:id --> DETAIL[id 입력 검사]
  STATUS --> STATE[실제 수집 중 여부 점검과 남은 기록 정리]
  STATE --> HISTORY[마지막 정상 실행과 requestId에 해당하는 기록 조회]
  HISTORY --> SRESP[수집 상태 응답]
  LIST --> PAGE[같은 조회 시점으로 전체 건수와 페이지 항목 조회]
  PAGE --> LRESP[목록과 페이지 정보 응답]
  DETAIL --> ROW[해당 ID의 실행 행 조회]
  ROW --> DRESP[실행 상세 응답 또는 없는 실행 404]
```

“공용 입력 검증”은 세 요청을 모두 한꺼번에 검사하는 단계가 아니라, **각 요청의 입력을 이미 정의된 공용 검증 규칙으로 검사**한다는 뜻이었다. 예를 들어 목록의 `page=0`은 이 단계에서 400으로 거부한다. 인증 실패는 401이며 업무 조회를 시작하지 않는다.

### 1.3 상태 조회에서 왜 실행 중인 행 외에 잠금도 확인하는가

`ingestion_runs.status`는 **마지막으로 DB에 기록한 실행 상태**다. `RUNNING` 행이 있다는 사실만으로 수집 프로세스가 지금도 살아 있다고 확정할 수 없다. 예를 들어 수집 도중 프로세스가 강제 종료되면 종료 상태를 기록할 기회를 잃어 RUNNING 행이 남을 수 있다.

수집기는 작업하는 동안 PostgreSQL의 **세션 잠금**을 보유한다. 이는 같은 수집이 동시에 실행되는 것을 막는 기존 장치다. 잠금을 가진 DB 세션이 종료되면 DB가 잠금을 해제한다. 상태 조회는 이 장치를 함께 확인해, 남아 있는 기록과 실제 실행을 구분한다. 단순히 실행 시간이 오래됐다는 이유로 중단 처리하지 않는다.

`recover()`는 **현재 수집 잠금과 DB 기록을 대조하고, 실제로 끝난 이전 프로세스가 남긴 미완료 기록을 정리하는 함수**다. 서버 시작과 상태 조회가 같은 실행 상태 확인 및 기록 정리 함수를 사용한다. 외부 정책 수집을 다시 시작하거나 중단된 API 호출을 이어서 실행하는 작업은 아니다.

```mermaid
flowchart TD
  CHECK[상태 점검과 실행 기록 정리 함수 호출] --> TRY{수집용 세션 잠금을 즉시 획득할 수 있는가}
  TRY -- 획득 성공 --> EXCLUSIVE[다른 수집이 같은 잠금을 보유하지 않음을 확인]
  EXCLUSIVE --> RECHECK[트랜잭션에서 정리 대상 행을 잠그고 최신 상태 재확인]
  RECHECK --> FIX[남은 미완료 행은 INTERRUPTED로 정리하고 반영 증거 보존]
  FIX --> RELEASE[실행 기록 정리 트랜잭션 종료와 수집 잠금 해제]
  RELEASE --> IDLE[isRunning=false 반환]
  TRY -- 다른 세션이 보유 --> OWNER[잠금 소유 세션과 일치하는 활성 실행 행 조회]
  OWNER --> RUNNING[isRunning=true와 일치하는 실행 반환]
  TRY -- 검사 실패 --> FALLBACK[새 연결로 확인 가능한 최근 기록 조회]
  FALLBACK --> UNKNOWN[조회 가능하면 isRunning=null 반환]
  FALLBACK --> ERROR[DB 기록도 조회 불가하면 503]
```

잠금이 사용 중이면 상태 조회는 수집이 끝날 때까지 기다리지 않는다. 현재 보유 세션과 실행 행을 대조하며, 일치하는 행이 아직 없으면 `isRunning=true`, `currentRun=null`, `activityWarning=LOCK_WITHOUT_RUN`을 반환한다. 접수 기록을 확정하기 전의 짧은 구간에도 이런 결과가 가능하다.

상태 확인용 연결이 수집 잠금을 획득한 경우에는 그 잠금을 유지한 채 실행 행도 잠그고 재확인한다. 이전 실행의 종료 처리가 막 끝났다면 그 결과를 보존하고, 여전히 미완료인 행만 INTERRUPTED로 정리한다. 이후 획득한 수집 잠금을 반드시 해제한다. 이미 정책 저장이 확정된 COMMITTED 증거와 집계는 보존한다. FAILED 또는 INTERRUPTED에 UNKNOWN 반영 상태가 남은 경우도 기존 실행 기록 정리 규칙에 따라 정리한다.

**따라서 상태 조회 GET에는 필요 시 실행 기록을 정리하는 DB 갱신이 포함된다.** 반면 실행 목록 GET과 실행 상세 GET은 기록만 읽고 실행 기록 정리 함수를 호출하지 않는다. 이 차이는 SPEC 6.5절에서 정한 현재 동작이다.

| 기존 그림의 용어 또는 응답 필드 | 풀어 쓴 의미 |
|---|---|
| HTTP 앱 생성 | 서버 시작 시 NestJS 서버 객체와 필요한 의존성을 준비하는 작업 |
| 현재 상태 | `/status` 요청을 처리하는 업무 이름. 수집 중 여부와 관련 실행 정보를 조립하는 과정 |
| 공통 실행 상태 확인과 기록 정리 | 서버 시작과 상태 조회가 재사용하는 `recover()` 함수. 잠금과 기록을 대조하고 남은 미완료 기록 정리 |
| 실제 수집 잠금 | 동시에 하나만 수집하도록 수집기가 보유하는 PostgreSQL 세션 잠금 |
| 실행 행 잠금 | 실행 기록 정리 중 같은 실행 행을 다른 종료 처리와 동시에 바꾸지 않도록 트랜잭션 안에서 잡는 행 단위 잠금 |
| currentRun | 현재 잠금을 가진 DB 세션과 소유 정보가 일치하는 ACCEPTED 또는 RUNNING 실행 |
| lastRun | 접수 시각이 가장 최근인 실행 기록 |
| lastSuccessfulRun | SUCCESS와 COMMITTED를 모두 만족하는 기록 중 종료 시각이 가장 최근인 실행 |
| requestedRun | 선택적으로 받은 requestId와 일치하는 웹 수집 접수 기록. 없으면 null |
| 공용 응답 변환 | DB 행에서 내부 세션 정보를 빼고 날짜를 UTC 문자열로 바꿔 목록·상세·상태에 같은 실행 형식 제공 |

### 1.4 목록 조회에서 왜 REPEATABLE READ와 COMMIT을 사용하는가

목록 API는 현재 코드에서 **두 번 조회**한다. 먼저 전체 건수를 세고, 그 다음 해당 페이지의 실행 행들을 읽는다.

| 순서 | 조회 | 사용하는 응답 필드 |
|---|---|---|
| 1 | 전체 실행 기록의 COUNT | `pagination.total`, `pagination.totalPages` |
| 2 | 접수 시각 내림차순과 ID 오름차순으로 정렬한 페이지 항목 SELECT | `items` |

두 조회 사이에 CLI나 예약 수집이 새 기록을 추가할 수 있다. 예를 들어 전체 20건을 센 직후 새 실행이 추가되면, 다음 조회는 21건이 된 자료에서 첫 페이지를 읽을 수 있다. 그러면 응답의 전체 건수는 새 실행을 제외한 20건인데 항목에는 그 새 실행이 들어가는 식으로 **건수와 항목의 기준 시점이 달라진다.**

REPEATABLE READ는 **같은 트랜잭션 안의 두 조회가 같은 DB 스냅샷, 즉 같은 시점의 확정된 데이터를 보게 하는 격리 수준**이다. 현재 목록 구현에서는 첫 데이터 조회 시점의 자료를 두 번째 조회에도 사용한다. 다른 수집의 기록 추가를 막는 방식이 아니라, 이번 응답에서 볼 데이터의 시점을 유지하는 방식이다. 다음 목록 요청에서는 새 자료가 보인다.

단일 SELECT로 필요한 결과를 모두 얻는 구현이라면 두 조회 사이의 시점 차이는 생기지 않는다. 지금 REPEATABLE READ를 쓰는 이유는 “조회에는 언제나 필요해서”가 아니라, **전체 건수와 페이지 항목을 별도 조회하면서도 같은 시점의 결과를 반환하기 위해서**다. SPEC 7.1절도 이 계약을 명시한다.

아래는 현재 코드가 수행하는 작업의 설명용 순서다. 검증에서 새로 실행한 SQL 증거를 뜻하지 않는다.

```text
읽기 전용 REPEATABLE READ 트랜잭션 시작
  → 전체 건수 COUNT
  → 같은 스냅샷으로 페이지 항목 SELECT
  → COMMIT으로 읽기 트랜잭션 종료
  → DB 연결 반환 후 목록 응답
```

**이 목록의 COMMIT은 새 데이터를 저장하는 작업이 아니다.** 트랜잭션은 읽기에도 사용할 수 있고, 명시적으로 시작한 트랜잭션은 정상 종료해야 한다. 여기서는 `SET TRANSACTION READ ONLY`로 쓰기를 금지했으므로 INSERT나 UPDATE를 수행하지 않는다. COMMIT은 두 조회를 묶었던 트랜잭션을 끝내고 그 스냅샷 사용을 마친다는 의미다. 조회 도중 오류가 나면 현재 구현은 해당 연결을 폐기하고 오류로 응답한다.

실행 기록 정리용 트랜잭션은 이와 구분해야 한다. 이 과정에서는 실제로 미완료 실행 기록을 갱신할 수 있으므로 그때의 COMMIT에는 갱신 확정이라는 의미도 있다.

제품 변경은 6개 파일이다. 새 컨트롤러는 Admin의 HTTP 역할에, 조회와 응답 변환은 Ingestion 실행 서비스에, DB 조건은 실행 저장소에 배치했다. 승인된 API 계약을 구현했으며 DB 스키마, Migration(스키마 변경 기록), 패키지와 웹 화면 변경은 없다. 기존 5초 연결과 30초 DB 응답 상한을 재사용한다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 6.5, T3-40~42 | HTTP 재시작 중 별도 CLI 유지, 실제 세션 비교와 부팅 시 실행 기록 정리 | 신규 HTTP 테스트, 기존 실행 기록 정리 및 종료 통합 테스트 | 통과 |
| 6.5~6.6, T3-43 | 잠금 검사 실패와 DB 전체 장애 구분 및 대기 상한 | HTTP의 null/STATE_UNVERIFIED와 503, 기존 실제 30초 SQL 및 가상 시간 검증 | 통과 |
| 7.1, T3-48 | WEB/CLI/CRON과 상태별 기록 정렬 및 페이지 | 같은 접수 시각 23건, 20/50/100건과 초과 페이지, 별도 연결의 동시 기록 추가 | 통과 |
| 7.1~7.3 | 인증, query 검증과 no-store | 실제 로그인, 쿠키 없음/변조/중복/만료, 중복 키/배열/미확인 키/안전 정수 범위 | 통과 |
| 7.2, T3-33 | 마지막 정상 실행의 판정과 수집 시각 | 접수와 종료 순서가 다른 정상 실행, COMMITTED인 실패 제외, 실제 3,998건 기록 조회 | 통과 |
| 7.2 | requestId 접수 조회와 공통 실행 응답 | 종료된 WEB 요청 조회, 없는 요청과 query 생략은 NULL, 목록과 상세 응답 동일 | 통과 |
| 7.2~7.3, T3-45 | 안전한 실패 필드와 UTC 시각, 원문 및 세션 정보 비노출 | 공용 응답 스키마 검사, 500/503 원문 차단과 소유 정보 제외 | 통과 |
| 7.3, T3-51 | 빈 기록, 초과 페이지와 없는 실행 및 오류 구분 | 0건 totalPages=0, 초과 페이지 빈 items, 전용 404, 내부 오류 500, DB 장애 503 | 통과 |

위 항목은 이번 API 범위다. T3 번호에 포함된 화면 사용과 최종 인수는 후속 Step에서 확인한다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
STEP25_EVIDENCE_PATH=/tmp/mvp3-step25-evidence.json npm run test --workspace apps/api -- --runTestsByPath \
  test/admin-ingestion.integration.spec.ts test/admin-ingestion-contract.spec.ts \
  test/ingestion-run-repository.integration.spec.ts test/ingestion-recovery.spec.ts \
  test/ingestion-recovery.integration.spec.ts test/ingestion-runs.spec.ts \
  test/ingestion-runs.integration.spec.ts test/ingestion-cli-process.integration.spec.ts \
  test/admin-access.spec.ts test/admin-batch-reviews.integration.spec.ts
git diff --check
```

| 테스트 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| admin-ingestion.integration.spec.ts | 실제 로그인, 세 GET, 목록 일관성, 부팅과 CLI, 안전한 오류 | 통합 | 38건 통과 |
| admin-ingestion-contract.spec.ts | 기존 수집 공용 입력 및 응답 계약 | 단위 | 통과 |
| ingestion-run-repository.integration.spec.ts | 실행 접수와 조건부 갱신 및 증거 저장 | 통합 | 통과 |
| ingestion-recovery.spec.ts | 실행 기록 정리 대기 상한과 늦은 응답 차단 | 단위 | 통과 |
| ingestion-recovery.integration.spec.ts | 실제 세션, 강제 종료, 실행 기록 정리 경쟁과 30초 DB 응답 상한 | 통합 | 통과 |
| ingestion-runs.spec.ts / ingestion-runs.integration.spec.ts | 종료 기록, 정리 및 반영 증거 보존 | 단위 / 통합 | 통과 |
| ingestion-cli-process.integration.spec.ts | 독립 CLI의 잠금 경쟁, 파일 로그, 종료 코드 및 Cron | 통합 | 통과 |
| admin-access.spec.ts | 기존 인증과 Origin(요청 출처) 보호 | 통합 | 통과 |
| admin-batch-reviews.integration.spec.ts | 기존 일괄 검수 HTTP 계약 | 통합 | 통과 |

최종 결과는 `10 passed, 225 passed`, 실행 시간 111.467초다. 전체 타입 검사, API 빌드와 변경 공백 검사도 통과했다. 전체 API 테스트 묶음은 이번 Step에서 실행하지 않았다.

초기 샌드박스 실행은 로컬 DB 접속이 EPERM으로 차단되어 권한을 받아 다시 실행했다. 첫 DB 실행에서 새 테스트의 준비 코드가 수집 잠금 없이 소유 세션을 조회해 5건 실패했다. 준비 코드가 실제 잠금을 획득하도록 수정하고 최종 회귀에 모두 포함해 통과했다. 제품이나 테스트 기대값을 낮추지 않았다.

- 정상 흐름: 독립 CLI 실행 중 HTTP 앱만 재시작해도 RUNNING을 유지하고 종료 후 SUCCESS/COMMITTED 및 마지막 정상 실행으로 조회된다.
- 진단 경고: 해당 CLI의 파일 로그 경로를 일반 파일로 막아도 종료 코드 0, 빈 failures와 마지막 정상 실행을 유지한다.
- 경쟁 흐름: 건수를 읽은 직후 다른 연결에서 실행을 추가해도 현재 페이지는 원래 시점의 1건을 반환하며 다음 조회에서 2건이 보인다.
- 장애 흐름: 잠금 검사만 실패하면 기존 기록과 확인 불가를 반환하고, API DB 연결을 종료하면 세 GET 모두 503이다. 연결을 다시 초기화해 테스트를 정리했다.

원본 로그는 `/tmp/mvp3-step25-regression.log`, `/tmp/mvp3-step25-build.log`에 있다.

## 4. DB 상태 변화

새 통합 테스트는 `mvp3_step25_<UUID>`라는 별도 DB와 검증 스키마를 생성해 Migration을 적용하고 종료 후 제거했다. 신규 CLI 자동 검증의 외부 응답만 기존 고정 자료를 사용했으며 수집, 정책 저장, 실행 기록과 잠금은 실제 제품 경로를 실행했다.

실제 CLI 이후 실행한 조회 (`$1`은 아래 실행 ID):

```sql
SELECT id, trigger, status, commit_outcome, result, failures
FROM ingestion_runs WHERE id = $1;
```

| 실행 ID | 관측 시점 | status (실행 상태) | commitOutcome / commit_outcome (DB 반영 여부) | result (확정 집계) |
|---|---|---|---|---|
| a027b61d-5e80-4152-bf2b-41e02e0e6f88 | HTTP 앱 재시작 후 | RUNNING | NOT_COMMITTED | NULL |
| a027b61d-5e80-4152-bf2b-41e02e0e6f88 | CLI 종료 후 SELECT | SUCCESS | COMMITTED | 신규 2, 검수 생성 2, 나머지 0 |

실행 중 값은 HTTP 관측이며 종료 값은 실제 SELECT다. 부팅 시 실행 기록 정리 테스트에서는 잠금이 사라진 ACCEPTED 행이 INTERRUPTED/NOT_COMMITTED로 바뀌고 `finishedAt=null`과 `RUN_STATE/PROCESS_INTERRUPTED`가 남는 것을 실제 DB 조회로 확인했다.

실제 온통청년 수집의 보존 DB `ingestion_verify_20261126_1795696665771`에는 별도 HTTP 앱을 연결해 실제 로그인 후 세 GET을 호출했다. 이 프로세스에는 임시 관리자 자격과 예약 실행 비활성화를 적용했고 기존 `.env`는 유지했다. 원본과 검수는 각각 3,998건, 공개 정책은 0건이었다.

실행한 SELECT (실행 요약은 조회 전후, 테이블 건수는 조회 전 확인):

```sql
SELECT id, trigger, status, stage, commit_outcome, result, failures,
       collected_at, finished_at
FROM ingestion_runs ORDER BY accepted_at DESC, id ASC LIMIT 5;

SELECT (SELECT count(*)::int FROM source_policies) AS sources,
       (SELECT count(*)::int FROM policy_reviews) AS reviews,
       (SELECT count(*)::int FROM policies) AS published;
```

| 관측 | id (실행 식별자) | status (실행 상태) | commit_outcome (반영 여부) | result (확정 집계) | failures (실패 정보) |
|---|---|---|---|---|---|
| 조회 전 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 | [] |
| 조회 후 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 | [] |

실행 요약 SELECT의 모든 반환 컬럼은 전후 동일했다. `collected_at`(수집 시각)은 `2026-11-26T12:42:25.730Z`, `finished_at`(종료 시각)은 `2026-11-26T12:42:27.538Z`다. 보존 DB와 기존 개발 자료는 삭제하거나 초기화하지 않았다.

전체 응답과 SELECT 증거는 `/tmp/mvp3-step25-real-api.json`, 신규 CLI 증거는 `/tmp/mvp3-step25-evidence.json`에 있다.

## 5. 입출력 타입과 실제 예시

기존 공용 타입을 그대로 사용한다 (`packages/shared/src/admin-ingestion.ts`):

```ts
export interface IngestionRunListResponse {
  items: IngestionRunView[];
  pagination: Pagination;
}

export interface IngestionStatusResponse {
  checkedAt: string;
  isRunning: boolean | null;
  activityWarning: 'STATE_UNVERIFIED' | 'LOCK_WITHOUT_RUN' | null;
  currentRun: IngestionRunView | null;
  lastRun: IngestionRunView | null;
  lastSuccessfulRun: IngestionRunView | null;
  requestedRun: IngestionRunView | null;
}
```

| 필드 | 타입 | 한글 설명 | 실제 값 예시 |
|---|---|---|---|
| isRunning | boolean 또는 null | 실제 수집 잠금 상태 | false |
| lastSuccessfulRun.id | string | 마지막 정상 수집 실행 ID | b661c964-d5fd-451a-9fb7-6098851029a8 |
| lastSuccessfulRun.collectedAt | string 또는 null | 마지막 정상 수집 시각, UTC | 2026-11-26T12:42:25.730Z |
| pagination.total | number | 전체 실행 기록 건수 | 1 |
| pagination.totalPages | number | 전체 페이지 수 | 1 |
| requestedRun | IngestionRunView 또는 null | 같은 requestId의 접수 기록 | null |

입력 예시: `GET /api/v1/admin/ingestion/runs?page=1&limit=20`.

실제 목록 출력의 핵심 필드:

```json
{
  "items": [
    {
      "id": "b661c964-d5fd-451a-9fb7-6098851029a8",
      "trigger": "CLI",
      "status": "SUCCESS",
      "commitOutcome": "COMMITTED",
      "result": {
        "counts": {
          "NEW": 3998,
          "CHANGED": 0,
          "MISSING": 0,
          "UNCHANGED": 0
        },
        "reviewCreatedCount": 3998,
        "reviewSupersededCount": 0,
        "publicViewUpdatedCount": 0
      },
      "collectedAt": "2026-11-26T12:42:25.730Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 1,
    "totalPages": 1
  }
}
```

## 6. API 호출 결과

보존 DB 검증에 실행한 명령:

```bash
node /tmp/mvp3-step25-real-api.cjs
```

이 스크립트는 빌드한 `createApplication`으로 로컬 임시 포트에 실제 HTTP 앱을 실행하고 로그인 POST, 세 GET과 오류 요청을 Node.js fetch로 호출한다. API 응답을 대체하지 않는다. 로그인 비밀번호, 쿠키와 인증 비밀값은 출력하거나 증거 파일에 저장하지 않았다.

실제 상태 출력의 핵심 필드 (200):

```json
{
  "checkedAt": "2026-11-27T10:20:23.789Z",
  "isRunning": false,
  "activityWarning": null,
  "currentRun": null,
  "requestedRun": null,
  "lastSuccessfulRun": {
    "id": "b661c964-d5fd-451a-9fb7-6098851029a8",
    "status": "SUCCESS",
    "commitOutcome": "COMMITTED",
    "collectedAt": "2026-11-26T12:42:25.730Z"
  }
}
```

| 요청 | 한글 설명 | SPEC 기준 | 실제 응답 | 일치 |
|---|---|---|---|---|
| GET /admin/ingestion/status | 현재 상태 | 200, 실제 잠금 및 마지막 정상 실행 | 200, isRunning=false, 실제 실행 ID | O |
| GET /admin/ingestion/runs?page=1&limit=20 | 기록 목록 | 200, 기본 페이지 계약 | 200, total=1, totalPages=1 | O |
| GET /admin/ingestion/runs/b661c964-d5fd-451a-9fb7-6098851029a8 | 상세 | 200, 공통 실행 형식 | 200, 목록과 같은 실행 | O |
| GET /admin/ingestion/runs?page=0 | 잘못된 페이지 | 400 BAD_REQUEST | 400 BAD_REQUEST | O |
| 존재하지 않는 올바른 UUID 상세 | 없는 실행 | 404 INGESTION_RUN_NOT_FOUND | 404 INGESTION_RUN_NOT_FOUND | O |
| 인증 쿠키 없는 상태 요청 | 인증 보호 | 401 ADMIN_UNAUTHORIZED | 401 ADMIN_UNAUTHORIZED | O |
| 관리자 응답 헤더 | 캐시 금지 | no-store | no-store | O |

오류 응답 예시 (404):

```json
{
  "code": "INGESTION_RUN_NOT_FOUND",
  "message": "수집 실행 기록을 찾을 수 없습니다."
}
```

개발 API 반영과 실제 확인:

```bash
docker compose -f compose.yaml -f compose.local.yaml up -d --build api
docker compose -f compose.yaml -f compose.local.yaml ps
docker compose logs --tail=5 api
```

개발 API와 DB는 healthy다. `http://127.0.0.1:4000/api/v1/health`를 fetch로 호출해 `200 {"status":"ok"}`를 받았고 인증 없는 상태 및 목록은 401과 no-store였다. `POLICY_SCHEDULE_READY` 로그는 예약 작업 1개, `0 0 4 * * *`, `Asia/Seoul`, 활성 상태, 다음 실행 `2026-11-28T04:00:00.000+09:00`을 반환했다. 개발 DB에 수동 재수집을 실행하지 않았다.

## 7. 화면 확인

해당 없음. 수집 운영 화면은 Step 26부터 구현한다.

## 8. 남은 문제와 미검증 범위

- Step 25의 미해결 실패 없음. PLAN의 두 완료 조건을 충족했다.
- 이번 작업에서 실시간 온통청년 재수집은 미실행. 2026-11-26 실제 성공 기록을 새 API로 읽었다. 신규 CLI 자동 검증의 외부 응답은 기존 고정 자료를 사용한다.
- 수집 운영 화면과 자동 갱신은 Step 26~28, 웹 수집 접수 POST는 Step 29 이후 범위다.
- 사용자 수정 중이던 `step-24-refactor.md`와 보존 검증 DB는 유지했다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `feat(mvp3-step25): 수집 상태와 실행 기록 조회 API 연결`

핵심 코드 읽는 순서:

1. `admin/controllers/admin-ingestion.controller.ts`: 세 GET의 공용 입력 검증과 Ingestion 서비스 위임.
2. `ingestion/services/ingestion-runs.service.ts`의 `findStatus`, `findList`, `toView`: 실행 기록 정리 결과, 읽기 전용 트랜잭션과 안전한 공통 응답.
3. `ingestion/repositories/ingestion-run.repository.ts`의 `findLastSuccessful`, `findPage`: 정상 판정과 정렬.
4. `main.ts`의 `createApplication`: HTTP 전용 부팅 시 실행 기록 정리와 실패 후 재확인.
