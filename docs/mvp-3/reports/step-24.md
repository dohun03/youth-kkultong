# MVP 3 Step 24 검증 리포트

- 작성 시각: 2026-11-23 21:28, 한국 시각
- Step 목표: 실제 CLI와 예약 수집의 공통 흐름에 실행 기록과 원자적 반영 증거 연결
- 실행 환경: Node.js v24.18.0, npm 11.16.0, PostgreSQL 17.11, 격리 테스트 DB 및 스키마, 개발 API 컨테이너
- 선행 작업: 사용자 요청으로 Step 23을 `36f7321`로 커밋

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 아래 7개 확인 항목 충족 |
| 테스트 | 관련 17개 묶음의 테스트 220건 중 220건 통과, 수정한 묶음의 최종 재검증 포함 |
| DB 상태 변화 | 실제 CLI와 CRON이 실행 행 생성. 정책 저장과 COMMITTED 집계 동시 확정, 중단된 실행은 다음 수집에서 실행 기록 정리 |
| API 호출 | 개발 API 상태 확인 200, `{"status":"ok"}` |
| 미검증 범위 | 실제 온통청년 호출, HTTP 수집 조회와 접수 API. 후속 Step에서 연결 |

## 1. 동작 흐름

이 그림은 이번에 연결한 **CLI와 예약 수집의 전체 흐름**이다. `수집 잠금`은 동시에 수집할 수 있는 프로그램을 하나로 제한하고, `실행 행 잠금`은 실행 기록 한 줄의 최종 변경이 엇갈리지 않게 보호한다.

```mermaid
flowchart TD
  CLI[명령줄 수집, CLI] --> START[공통 importPolicies 호출]
  CRON[매일 한국 시각 04시, CRON] --> START
  START --> LOCK{전용 DB 연결에서 수집 잠금 획득}
  LOCK -- 이미 사용 중 --> SKIP[중복 로그와 종료 코드 2]
  LOCK -- 획득 --> RECOVER[같은 잠금 아래 이전 미종료 기록 정리]
  RECOVER --> ACCEPT[이번 실행 ACCEPTED 저장, 같은 ID로 파일 로그 시작]
  ACCEPT --> RUN[RUNNING과 시작 시각 기록]
  RUN --> API[온통청년 조회, 전체 검증, 변환과 해시 계산]
  API --> UNKNOWN[DB 시각 조회, UNKNOWN 저장]
  UNKNOWN --> SAVE[같은 연결에서 정책 저장 트랜잭션 시작]
  SAVE --> PROOF[원본, 검수, 조회수와 COMMITTED 증거 저장]
  PROOF --> COMMIT[한 번에 COMMIT]
  SAVE -- 저장 또는 증거 오류 --> ROLLBACK[전체 롤백, 허용된 충돌만 한 번 재시도]
  COMMIT -- 응답 불명 --> DISCARD[원래 연결 폐기 후 새 연결에서 증거 조회]
  COMMIT -- 확인 --> FINISH[별도 종료 연결에서 실행 기록 한 줄 잠금]
  ROLLBACK --> FINISH
  DISCARD --> FINISH
  API -- 오류 --> FINISH
  FINISH --> CLEAN[원래 수집 잠금과 연결 정리]
  CLEAN --> END[최종 파일 로그, SUCCESS 또는 FAILED 저장과 확정]
```

수집 잠금을 얻은 같은 연결이 접수, 외부 수집과 정책 저장을 이어간다. 정책 자료와 실행 증거는 하나의 트랜잭션에서 확정한다. 종료 연결은 실행 행을 잠근 동안 원래 연결 정리를 기다린다. 반영 불명에서 증거를 조회하는 새 연결은 정책 저장을 다시 실행하지 않는다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 6.2, T3-31~32 | 잠금 획득 뒤 접수, 실제 시작, CLI와 CRON 구분 및 중복 차단 | 실제 CLI 프로세스 경쟁, 실제 등록된 예약 타이머, DB trigger 조회 | 통과 |
| 6.2~6.3, T3-33~34 | 모든 파일 이벤트의 실행 ID 일치, 같은 정책 저장 트랜잭션의 실행 증거 | 실제 CLI 파일과 DB 행 대조, 증거 쓰기 실패 주입 | 통과 |
| 6.3, T3-34 | 기존 충돌 재시도와 매 시도의 증거 콜백 | 증거 저장에 40P01 및 40001 각각 주입, 두 번째 시도의 단일 확정 확인 | 통과 |
| 6.3~6.4, T3-35~37 | 확정 결과 보호, 로그 및 정리 실패 구분, COMMIT 응답 유실 | 실제 COMMIT 전후 연결 종료, 새 연결 증거 조회, 파일과 기본 로그 실패 | 통과 |
| 6.5, T3-38~42 | 실제 CLI 강제 종료 후 다음 CLI의 이전 실행 기록 정리, 살아 있는 CLI 보존 | 외부 조회, 원본 저장, 검수 저장, COMMIT 직후 독립 프로세스 종료 및 다음 수집 | 통과 |
| 6.6, T3-36~37, T3-43 | DB와 로그의 대기 상한 및 늦은 후속 변경 차단 | 기존 잠금, 실행 종료, 실행 기록 정리의 단위 및 실제 DB 통합 회귀 | 통과 |
| PLAN Step 24 개발 환경 | API와 CLI 공용 빌드, 기존 자동 수집 설정과 등록 유지 | 이미지 빌드, 컨테이너 교체, 실제 HTTP, CLI 앱 초기화, 스케줄 등록 로그 및 파일 해시 | 통과 |

파일 기록이 실패하면 대체 기록 성공 여부와 함께 LOG 오류를 보존한다. 확정 집계가 없는 종료 기록은 NULL 집계를 사용한다. 기존 테스트의 성공 기대값이나 0건 집계가 이 명세와 어긋난 곳은 실패 상태 및 NULL 기준으로 맞추고 실제 DB 보존 검증을 유지했다.

## 3. 테스트 결과

주요 실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-run.spec.ts test/ingestion-run.integration.spec.ts test/ingestion-cli-process.integration.spec.ts test/ingestion-failure.integration.spec.ts test/ingestion-success.integration.spec.ts test/policy-schedule.integration.spec.ts test/policy-storage-retry.integration.spec.ts test/import-policies.spec.ts test/import-policies.integration.spec.ts test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-lock.spec.ts test/ingestion-lock.integration.spec.ts test/ingestion-collection.spec.ts test/ingestion-recovery.spec.ts test/ingestion-recovery.integration.spec.ts test/ingestion-run-repository.integration.spec.ts --json --outputFile=/tmp/step24-final.json
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-run.spec.ts test/ingestion-run.integration.spec.ts test/ingestion-failure.integration.spec.ts test/ingestion-cli-process.integration.spec.ts --json --outputFile=/tmp/step24-recheck.json
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-failure.integration.spec.ts --json --outputFile=/tmp/step24-failure-final.json
docker compose build api
docker compose up -d --no-deps api
git diff --check
```

| 테스트 | 한글 설명 | 종류 | 고유 건수 |
|---|---|---|---|
| ingestion-cli-process.integration | 실제 CLI 종료 코드 0/1/2, ID 일치, 강제 종료 후 실행 기록 정리, 검색 API와 예약 실행 경쟁 | 통합 | 14 |
| ingestion-run 및 ingestion-run.integration | 전체 실행 연결, 파일 로그, 증거 쓰기 실패와 충돌 재시도, COMMIT 응답 유실 | 단위, 통합 | 14 + 22 |
| ingestion-failure.integration | 실제 저장 실패, 롤백과 연결 단절 시 후속 연결의 역할 | 통합 | 9 |
| ingestion-success.integration | 원본 및 검수 저장, 수집 결과와 실제 DB 보존 | 통합 | 7 |
| import-policies 및 import-policies.integration | 실제 CLI 앱의 종료 코드, 풀 정리와 출력 순서 | 단위, 통합 | 8 + 5 |
| policy-schedule.integration | 실제 HTTP 서버의 타이머 등록, CRON 출처와 실패 뒤 다음 예약 실행 | 통합 | 4 |
| policy-storage-retry.integration | 기존 정책 저장 충돌 재시도와 같은 연결 유지 | 통합 | 7 |
| ingestion-runs 및 ingestion-runs.integration | 종료 기록, 확정 결과 보존과 행 잠금 경쟁 | 단위, 통합 | 6 + 10 |
| ingestion-lock 및 ingestion-lock.integration | 실제 잠금 소유, 중복 차단과 연결 폐기 | 단위, 통합 | 40 + 12 |
| ingestion-collection | 기존 순차 수집과 전체 검증 | 단위 | 30 |
| ingestion-recovery 및 ingestion-recovery.integration | 재시작 후 실행 기록 정리, 실제 DB 30초 상한과 늦은 응답 | 단위, 통합 | 8 + 20 |
| ingestion-run-repository.integration | 소유 세션, 조건부 갱신과 확정 결과 보존 | 통합 | 4 |

17개 묶음 회귀의 최초 결과는 219건 통과, 1건 실패였다. 실패는 연결 개수를 두 개로 기대하던 테스트였으며 실제 연결은 원래 저장, 증거 조회, 종료 기록의 세 개였다. 이후 테스트의 관측 메서드를 감싼 제한 코드 때문에 모의 함수 참조가 사라지는 문제와 관측 변수의 범위를 수정했다. 후속 연결에 정책 저장 SQL이 없음을 검사해 저장 재실행 방지도 확인한다. 실행별 최종 결과 파일에 실패 이력과 재검증 결과를 구분해 보관했다.

수정한 4개 묶음을 재검증해 58건이 통과했고, 마지막 관측 코드를 수정한 실패 회귀 묶음은 최종 9건 모두 통과했다. 세 결과 파일에서 각 테스트 묶음의 마지막 실행 결과를 기준으로 집계하면 총 220건 모두 통과다. 전체 타입 검사, API 빌드와 변경 공백 검사도 통과했다.

CLI 시험은 기존 명령줄 진입점을 독립 Node 프로세스에서 실행한다. 예약 수집은 실제 HTTP 앱에 등록된 타이머가 공통 서비스를 호출한다. 외부 온통청년 응답은 모의 자료로 제공하고 DB 및 수집·저장·실행 기록 정리·종료는 실제 구현을 사용한다. 테스트의 격리 DB와 스키마는 종료 후 제거한다.

## 4. DB 상태 변화

아래는 실제 CLI 진입점에서 수집한 뒤 수행한 SELECT 결과다. 전체 실행 증거는 `/tmp/step24-cli-evidence.json`에 저장했다.

```sql
SELECT id, trigger, status, commit_outcome, result, failures, collected_at, finished_at
FROM ingestion_runs WHERE id = $1;
SELECT external_id, title, last_collection_result, last_collected_at
FROM source_policies ORDER BY external_id LIMIT 5;
SELECT kind, status, source_policy_id FROM policy_reviews ORDER BY id LIMIT 5;
SELECT external_id, title, view_count FROM policies ORDER BY external_id LIMIT 5;
```

매개변수 `$1`은 `ac14a71d-17a9-41b2-ad06-c819a09a0477`이다.

변경 전은 테스트에서 기존 정책을 준비하고 `state()`로 원본, 검수와 공개 테이블을 실제 조회해 비교했다. 변경 전 SELECT 출력은 별도 증거 파일에 보관하지 않았다. 아래 표는 증거 파일에 저장한 변경 후 실제 결과만 기재한다.

| id, 실행 ID | trigger, 실행 출처 | status, 실행 상태 | commit_outcome, DB 반영 | collected_at, 수집 시각 | finished_at, 종료 시각 |
|---|---|---|---|---|---|
| ac14a71d-17a9-41b2-ad06-c819a09a0477 | CLI | SUCCESS | COMMITTED | 2026-11-23T12:26:34.046Z | 2026-11-23T12:26:34.082Z |

| external_id, 외부 ID | title, 원본 제목 | last_collection_result, 수집 판정 | last_collected_at, 수집 시각 |
|---|---|---|---|
| outside | 수집 밖의 기존 정책 | MISSING | NULL |
| policy-0 | CLI가 변경한 제목 | CHANGED | 2026-11-23T12:26:34.046Z |
| policy-1 | CLI가 추가한 정책 | NEW | 2026-11-23T12:26:34.046Z |

실행 기록과 두 원본의 수집 시각이 동일한 DB 시계 값이다.

| kind, 검수 유형 | status, 검수 상태 | source_policy_id, 원본 ID |
|---|---|---|
| CHANGED | PENDING | fc6b4c81-ada3-4fc5-9a29-9457cf7ccd1b |
| NEW | PENDING | b83cee18-1559-486c-a63e-4dde277259b8 |

| external_id, 외부 ID | title, 공개 제목 | view_count, 공개 조회수 |
|---|---|---|
| outside | 수집 밖의 기존 정책 | NULL |
| policy-0 | 이전 제목 | 20 |

공개 본문은 기존 승인 내용을 유지하고 조회수만 갱신됐다. 실행의 result는 다음 절의 실제 결과와 같고 failures는 빈 배열이다.

## 5. 입출력 타입과 실제 예시

```ts
export type IngestionLockResult<T> = { status: 'COMPLETED'; value: T } | { status: 'ALREADY_RUNNING' };
```

실제 CLI는 `importPolicies('CLI')`, 예약 실행은 `importPolicies('CRON')`을 호출한다. 반환값은 기존 수집 결과 형식을 유지한다.

| 필드 | 타입 | 한글 설명 | 실제 값 |
|---|---|---|---|
| status | 문자열 | 공통 수집 반환 상태 | COMPLETED |
| counts | 건수 객체 | 신규, 변경, 동일, 누락 | NEW 1, CHANGED 1, UNCHANGED 0, MISSING 1 |
| reviewCreatedCount | number | 검수 생성 건수 | 2 |
| reviewSupersededCount | number | 기존 검수 대체 종료 건수 | 0 |
| publicViewUpdatedCount | number | 공개 조회수 갱신 건수 | 1 |

실제 DB result와 최종 파일 로그의 같은 집계:

```json
{
  "counts": { "NEW": 1, "CHANGED": 1, "MISSING": 1, "UNCHANGED": 0 },
  "reviewCreatedCount": 2,
  "reviewSupersededCount": 0,
  "publicViewUpdatedCount": 1
}
```

최종 파일 로그의 핵심 필드:

```json
{
  "runId": "ac14a71d-17a9-41b2-ad06-c819a09a0477",
  "event": "RUN_FINISHED",
  "stage": "COMPLETE",
  "status": "SUCCESS",
  "saved": true,
  "commitOutcome": "COMMITTED",
  "saveAttempts": 1,
  "failures": []
}
```

## 6. API 호출 결과와 개발 환경 확인

신규 수집 API는 후속 단계에서 연결한다. 개발 API의 기존 상태 확인을 실제 실행했다.

```bash
docker compose exec -T api node -e 'fetch("http://127.0.0.1:4000/api/v1/health").then(async r=>console.log(r.status,await r.text()))'
```

응답은 `200 {"status":"ok"}`였다.

개발 DB에서 최신 Migration `CreateIngestionRuns1795114800000`이 이미 적용돼 있고 활성 실행 조회는 빈 배열이었다. 이번 Step에서 Migration은 추가하지 않았다.

실제 부팅 로그의 스케줄 등록은 다음과 같다.

```json
{"event":"POLICY_SCHEDULE_READY","jobName":"policy-daily-import","jobCount":1,"cron":"0 0 4 * * *","timeZone":"Asia/Seoul","active":true,"nextRunAt":"2026-11-24T04:00:00.000+09:00"}
```

같은 API 컨테이너에서 CLI용 `AppModule`을 실제 초기화한 결과 `cliService=true`, `scheduleLoaded=false`였다. 로컬 API 빌드와 개발 컨테이너의 주요 파일 SHA-256도 일치했다.

| 파일 | SHA-256 |
|---|---|
| cli/import-policies.js | dd8bac3726fbef875e44cbff5bf1e57c9dce48cffab837d8b904bf768f78cfab |
| modules/ingestion/services/ingestion.service.js | 4bc41a9f00c4e3bf22ab034cda1dae9233aef802ef8ea2e43e3096597547ce25 |
| modules/ingestion/services/ingestion-runs.service.js | 7bbc37b48e575855f51b94de2497a50ae6be26ada6397e33782d5ad39643602d |

## 7. 화면 확인

해당 없음.

## 8. 남은 문제와 미검증 범위

- 실제 온통청년 API 호출은 수행하지 않았다. 수집 통합 검증은 격리 DB와 모의 외부 응답을 사용했다.
- 운영 상태 조회 API와 HTTP 부팅 시 실행 기록 정리는 Step 25, 웹 수집 접수는 Step 29의 연결 범위다.
- 개발 API는 새 이미지로 실행하고 기존 04:00 자동 수집 설정을 유지한다. 개발 정책을 수동 재수집하지 않았다.
- 기존 사용자 작업물 `.vscode/`를 보존했다.

## 9. 추천 커밋

- `feat: CLI와 예약 수집에 공통 실행 기록 연결`
