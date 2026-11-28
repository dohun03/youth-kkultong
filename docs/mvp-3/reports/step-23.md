# MVP 3 Step 23 검증 리포트

- 작성 시각: 2026-11-23 19:05 (한국 시각)
- Step 목표: 실제 수집 잠금과 소유 세션을 기준으로 미완료 실행과 DB 반영 여부를 판정하고 기록 정리
- 실행 환경: 기존 Docker PostgreSQL 17.11 컨테이너, Node.js v24.18.0, npm 11.16.0, 별도 생성한 테스트 DB
- 구현 진입점: `IngestionRunsService.recover()`, 같은 잠금을 유지하는 새 접수용 `recoverWhileLocked(runner)`

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 이번 Step의 실행 기록 정리 관련 7개 확인 항목 모두 충족, 후속 연결 범위는 별도 표기 |
| 테스트 | 최종 8개 묶음 114건 중 114건 통과 |
| DB 상태 변화 | 잠금이 사라진 활성 실행은 INTERRUPTED로 정리, COMMITTED 증거와 집계 보존, 증거 없는 UNKNOWN은 NOT_COMMITTED로 확정 |
| API 호출 | 해당 없음, HTTP 연결은 Step 25 |
| 미검증 범위 | CLI와 Cron의 실행 기록 연결은 Step 24, HTTP 부팅 및 조회 연결은 Step 25. 실제 외부 온통청년 호출 미실행 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A[전용 DB 연결 확보] --> B{고정 수집 잠금 획득}
  B -- 획득 --> C[현재 연결의 실제 소유 확인]
  C --> D[트랜잭션 시작과 정리 대상 FOR UPDATE]
  D --> E[최신 상태와 원자적 반영 증거 확인]
  E --> F[활성 실행은 INTERRUPTED, 종료 실행은 UNKNOWN만 정리]
  F --> G[COMMIT 후 잠금 해제와 연결 반환]
  B -- 사용 중 --> H[현재 DB, 키, PID와 세션 시작 시각 대조]
  H --> I[현재 실행 또는 잠금 사용 중과 기록 확인 중 반환]
  A -- 오류 --> J[실패한 연결 폐기]
  D -- 오류 --> J
  B -- 검사 오류 --> J
  J --> K{새 연결에서 기록 조회}
  K -- 가능 --> L[isRunning=null과 최근 기록 반환]
  K -- 불가 --> M[안전한 503 오류 전달]
```

정리 대상의 조회와 변경은 수집용 세션 잠금 및 행 잠금 안에서 수행한다. 기존 종료 처리가 먼저 행을 잠갔다면 그 처리가 끝난 뒤 다시 읽어 이미 확정된 SUCCESS 또는 FAILED를 보존한다. 새 접수에서는 `recoverWhileLocked`가 내부 트랜잭션만 확정하고, 호출자가 같은 수집 잠금을 유지한 채 새 행을 생성한다. 실행 상태 확인 또는 기록 정리 실패 시 전용 연결을 폐기해 미확정 트랜잭션을 정리하며, 연결 종료 시도 자체를 잠금 해제나 미반영의 증거로 사용하지 않는다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 6.5, T3-38 | 접수 직후, 수집 중, COMMIT 전 중단을 실제 잠금 소멸 후 실행 기록 정리 | 독립 소유 프로세스의 세 단계에서 SIGKILL 후 `recover` 호출 | 통과 |
| 6.5, T3-39 | COMMIT 후 종료 기록이 없더라도 확정 집계 보존 | 독립 프로세스의 COMMIT 후 강제 종료와 실제 SELECT | 통과 |
| 6.5, T3-40~41 | 살아 있는 소유자, PID 재사용, 대응 기록 없는 잠금 구분 | 별도 프로세스, PID 및 시작 시각 1마이크로초 불일치, 다른 DB와 다른 키 | 실행 기록 정리 함수 범위 통과. 실제 CLI 기록 연결은 Step 24 |
| 6.5, T3-42 | 종료 행 잠금 뒤 최신 상태 확인 및 같은 잠금 아래 새 접수 | PostgreSQL의 실제 행 잠금 대기를 관찰하고 SUCCESS 및 FAILED 확정, 다음 ACCEPTED 생성 | 통과 |
| 6.5, T3-43 | 검사 실패를 정상 대기 또는 빈 기록으로 바꾸지 않음 | 잠금 확인 실패, 실제 SQL 오류, 사용 불가 DB, 장애 해소 후 재조회 | 내부 결과와 503 예외 통과. HTTP 응답 검증은 Step 25 |
| 6.5, T3-36 | 남은 FAILED 또는 INTERRUPTED의 UNKNOWN 해소, COMMIT 응답 유실과 ROLLBACK 성공만으로 미반영 단정 금지 | 실제 COMMIT 전송 유무 두 경우에서 후속 ROLLBACK, 잠금 유지 중 조회 및 해제 뒤 실행 기록 정리 | 통과 |
| 6.6, T3-36, T3-43 | 연결 5초, SQL 30초, 잠금 해제 및 반환 5초, 늦은 후속 처리 차단 | 가상 시간의 무응답과 늦은 완료, 실제 `pg_sleep(31)` 및 후속 재조회 | 통과 |

경과 시간은 중단 판정에 사용하지 않는다. `backend_start::text`로 읽은 PostgreSQL 세션 시작 시각을 Date로 변환하지 않고 조건부 UPDATE에 전달해 마이크로초를 보존한다. 반영 증거가 이미 COMMITTED로 확정된 행은 유지하며, FAILED 또는 INTERRUPTED의 UNKNOWN을 정리할 때 상태, 단계, 오류와 종료 시각은 보존한다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-recovery.spec.ts test/ingestion-recovery.integration.spec.ts test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-run-repository.integration.spec.ts test/ingestion-lock.spec.ts test/ingestion-lock.integration.spec.ts
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-recovery.integration.spec.ts test/ingestion-cli-process.integration.spec.ts --verbose --silent=false
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-recovery.spec.ts test/ingestion-recovery.integration.spec.ts test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-run-repository.integration.spec.ts test/ingestion-lock.spec.ts test/ingestion-lock.integration.spec.ts test/ingestion-cli-process.integration.spec.ts --json --outputFile=/tmp/youth-kkultong-step23-tests.json
node /tmp/youth-kkultong-step23-readback.cjs
git diff --check
```

| 테스트 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| `ingestion-recovery.spec.ts` | 연결, SQL, COMMIT, 해제와 반환 무응답 및 늦은 응답 차단 | 단위 | 8건 통과 |
| `ingestion-recovery.integration.spec.ts` | 실제 프로세스 중단, 세션 대조, 행 잠금 경쟁 및 실행 상태 확인과 기록 정리 | 통합 | 20건 통과 |
| `ingestion-runs.spec.ts`, `ingestion-runs.integration.spec.ts` | 종료 경계와 확정 결과 보존 | 단위, 통합 | 6건, 10건 통과 |
| `ingestion-run-repository.integration.spec.ts` | 소유 세션과 이전 상태의 조건부 갱신 | 통합 | 4건 통과 |
| `ingestion-lock.spec.ts`, `ingestion-lock.integration.spec.ts` | 기존 잠금, 연결 정리와 대기 상한 | 단위, 통합 | 40건, 12건 통과 |
| `ingestion-cli-process.integration.spec.ts` | 기존 CLI의 독립 프로세스 경쟁, 종료와 스케줄러 회귀 | 통합 | 14건 통과 |

전체 타입 검사, API 빌드와 변경 공백 검사는 통과했다. 최종 실행은 100.289초에 8개 묶음 114건이 모두 통과했으며 결과는 `/tmp/youth-kkultong-step23-tests.json`에 저장했다. 선행 7개 묶음의 99건, 실제 30초 상한을 보강한 실행 기록 정리와 기존 CLI 회귀 34건도 통과했다. 기존 DB 컨테이너가 정지돼 있어 시작했으며, 테스트는 `mvp3_step23_<UUID>` 등 격리 DB 및 기존 테스트 전용 스키마를 생성하고 제거한다. 개발 정책 자료를 변경하거나 외부 온통청년 API를 호출하지 않았다.

독립 실행 기록 정리 검증 프로세스는 실제 잠금 서비스와 실행 저장소로 접수와 반영 증거를 만든다. 이 준비 경로는 Step 24의 실제 CLI 실행 기록 연결을 대체하지 않는다. 기존 CLI 회귀는 실제 CLI 진입점과 별도 프로세스를 사용하고 외부 응답만 기존 모의 자료로 제공한다.

핵심 흐름:

- 정상 실행 기록 정리: 새 연결에서 수집 잠금을 얻은 뒤 미종료 행을 INTERRUPTED로 정리하고 잠금을 반환했다.
- 실행 중: 다른 프로세스가 실제 잠금을 보유하면 같은 소유 세션의 활성 기록을 현재 실행으로 반환했다.
- 확정 경합: 기존 종료 행 잠금 뒤 최신 결과를 읽어 SUCCESS 및 FAILED를 중단으로 바꾸지 않았다.
- 장애: 실제 31초 SQL 응답 중 30초에 대기를 중단하고 UNKNOWN을 유지했다. 늦은 작업이 상태를 변경하지 않았고 다음 실행 기록 정리에서 NOT_COMMITTED로 확정했다.

## 4. DB 상태 변화

리포트용 별도 DB `mvp3_step23_a1230404660141d294cc4be1d1eac8fa`에서 실제 실행 기록 정리 함수를 호출했다. 이 DB는 조회를 마친 뒤 삭제했다.

모든 검증 종료 후 `pg_database`에서 `mvp3_step23_%` 이름을 조회한 결과는 0행이었다. `current_setting('server_version')`의 실제 값은 `17.11 (Debian 17.11-1.pgdg12+2)`였다.

실행한 조회:

```sql
SELECT id, status, stage, commit_outcome, result, failures, finished_at, updated_at
FROM ingestion_runs WHERE id = $1;
```

매개변수 `$1`: `78f93814-140c-4de1-820b-e9b12199b391`.

변경 전:

| id | status | stage | commit_outcome | finished_at | updated_at |
|---|---|---|---|---|---|
| 78f93814-140c-4de1-820b-e9b12199b391 | RUNNING | DATABASE | COMMITTED | NULL | 2026-11-23T10:02:03.784Z |

변경 후:

| id | status | stage | commit_outcome | finished_at | updated_at |
|---|---|---|---|---|---|
| 78f93814-140c-4de1-820b-e9b12199b391 | INTERRUPTED | RUN_STATE | COMMITTED | NULL | 2026-11-23T10:02:03.800Z |

전후 같은 `result`:

```json
{
  "counts": { "NEW": 2, "CHANGED": 1, "MISSING": 4, "UNCHANGED": 3 },
  "reviewCreatedCount": 3,
  "reviewSupersededCount": 1,
  "publicViewUpdatedCount": 2
}
```

`failures`는 빈 배열에서 다음 값으로 변경됐다.

```json
[{ "stage": "RUN_STATE", "reason": "PROCESS_INTERRUPTED" }]
```

컬럼 설명:

| 컬럼 | 한글 설명 |
|---|---|
| id | 실행 식별자 |
| status | 실행 상태 |
| stage | 마지막 확인 단계 |
| commit_outcome | DB 반영 여부 |
| result | 확정 집계: NEW 신규, CHANGED 변경, MISSING 누락, UNCHANGED 동일 |
| reviewCreatedCount, reviewSupersededCount, publicViewUpdatedCount | 검수 생성, 검수 대체 종료, 공개 조회수 갱신 건수 |
| failures | 안전한 오류 단계와 원인 |
| finished_at | 실제 종료 확인 시각, 중단으로 정리된 실행은 NULL |
| updated_at | 상태 갱신 및 중단 발견 시각, 표의 시각은 UTC |

## 5. 입출력 타입과 실제 예시

타입 정의:

```ts
export interface IngestionRecoveryState {
  isRunning: boolean | null;
  activityWarning: 'STATE_UNVERIFIED' | 'LOCK_WITHOUT_RUN' | null;
  currentRun: IngestionRun | null;
  lastRun: IngestionRun | null;
}
```

내부 서비스 타입이며 `IngestionRun`은 Ingestion 소유 DB 엔티티다. 공개 HTTP 응답 변환은 Step 25에서 연결한다.

| 필드 | 타입 | 한글 설명 | 실제 값 예시 |
|---|---|---|---|
| isRunning | boolean 또는 null | 실제 잠금 관측에 따른 실행 여부 | false |
| activityWarning | 고정 코드 또는 null | 상태 확인 불가 또는 대응 실행 정보 없음 | null |
| currentRun | IngestionRun 또는 null | 실제 잠금 소유자와 일치하는 활성 실행 | null |
| lastRun | IngestionRun 또는 null | 조회 가능한 최근 실행 | 위 실행의 INTERRUPTED와 COMMITTED |

실제 호출 입력은 인자가 없는 `await service.recover()`다. 위 DB를 입력 상태로 사용했다.

실제 출력의 핵심 필드:

```json
{
  "isRunning": false,
  "activityWarning": null,
  "currentRun": null,
  "lastRun": {
    "id": "78f93814-140c-4de1-820b-e9b12199b391",
    "status": "INTERRUPTED",
    "commitOutcome": "COMMITTED",
    "result": {
      "counts": { "NEW": 2, "CHANGED": 1, "MISSING": 4, "UNCHANGED": 3 },
      "reviewCreatedCount": 3,
      "reviewSupersededCount": 1,
      "publicViewUpdatedCount": 2
    }
  }
}
```

## 6. API 호출 결과

해당 없음. API 계약과 경로 변경은 없으며 HTTP 부팅 시 실행 기록 정리 및 조회 연결은 Step 25 범위다.

## 7. 화면 확인

해당 없음. 화면 변경이 없어 웹 컨테이너를 재생성하지 않았다.

## 8. 남은 문제와 미검증 범위

- Step 23의 미해결 실패는 없다.
- Step 24에서 실제 CLI와 Cron의 공통 실행 흐름에 접수, 실행 기록 정리, 반영 증거와 종료를 연결한다. 독립 소유 프로세스 검증만으로 실제 CLI의 실행 기록 연결까지 완료했다고 판단하지 않는다.
- Step 25에서 HTTP 부팅 및 조회 진입점을 연결하고, 확인 불가와 503의 실제 HTTP 응답을 검증한다.
- 실제 외부 API 호출과 운영 환경 전환은 이번 범위에서 수행하지 않았다.

## 9. 추천 커밋

- `feat: 실제 잠금과 반영 증거에 따른 수집 실행 기록 정리 추가`
