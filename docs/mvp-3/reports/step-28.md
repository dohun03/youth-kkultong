# MVP 3 Step 28 검증 리포트

- 작성일: 2026-11-28 (한국 시각)
- Step 목표: 현재 수집 상태를 자동 갱신하면서 선택한 과거 기록과 목록 페이지를 보존
- 실행 환경: Node.js 24.18.0, PostgreSQL 17.11, 실제 NestJS API(서버 호출 인터페이스), Next.js 운영 빌드 웹과 Playwright 1.64.0
- 착수 확인: Step 27 완료, 작업 트리 깨끗함, PLAN과 SPEC 8장 공통 인증 및 8.3절과 실제 코드에 범위 충돌 없음

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | Step 28의 조회 범위 구현, 세부 검증은 2절 |
| 테스트 | 28건 중 28건 통과 (기존 20 + 신규 8, 두 실행 종료 코드 0) |
| DB 상태 변화 | 합성 실행의 상태 전이는 격리 DB에만 적용. 실제 보존 수집 DB의 실행 행은 조회 전후 동일 |
| API 호출 | 기존 상태, 목록, 상세 GET 사용. 실제 로그인과 개발 웹 조회 200 |
| 개발 진입점 | 새 빌드의 web 컨테이너 정상, `http://localhost:3000/admin/ingestion` |
| 범위 | 웹 접수, 미확정 요청 ID 처리는 Step 29~30, 전체 수집 경로 경쟁은 Step 31 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A[로그인 후 진입 또는 수동 새로고침 및 탭 복귀] --> B{표시 중이고 재조회 가능 시각이 지났는가}
  B -- 숨김 또는 대기 중 --> C[기존 선택과 페이지 보존]
  B -- 가능 --> D[현재 상태와 현재 목록 페이지 및 선택 상세 GET]
  D --> E[각 영역의 결과 또는 오류 반영]
  E --> F{모든 조회가 끝났는가}
  F -- 아니오 --> G[다음 주기를 시작하지 않고 응답 대기]
  G --> F
  F -- 예 --> H{활성 또는 확인 불가 및 조회 오류가 있는가}
  H -- 예 --> I[최소 5초와 Retry-After 대기 후 반복]
  I --> B
  H -- 아니오 --> J[종료 결과 반영 후 자동 조회 중지]
  D -- 401 --> K[기존 공통 인증으로 보호 화면 제거]
```

읽기 전용 화면이다. 기존 API의 인증과 상태 확인 및 잠금 경계를 재사용하며 새 트랜잭션이나 잠금을 추가하지 않았다. 선택 또는 페이지 변경으로 취소한 이전 주기는 응답을 반영하지 않는다. 탭 복귀의 두 이벤트는 100ms로 모으고 진행 중 조회가 있으면 완료 후 한 번만 추가 조회한다.

상태, 목록 또는 상세 중 하나라도 활성 응답이면 다시 조회한다. 서로 다른 GET 사이에 수집이 종료돼 상태는 유휴, 상세는 실행 중으로 관측된 경우도 마지막 상세를 다시 확인한다. 실패한 갱신은 기존 상세와 목록을 보존하며, 현재 상태 조회 실패를 수집 대기로 표시하지 않는다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 8.3절, T3-50 조회 범위 | 활성 실행을 5초 간격으로 읽고 최종 결과를 반영한 뒤 중지 | 실제 활성 실행의 확정 전이와 후속 요청 수 비교, 응답 사이 종료 경쟁 | 통과 |
| 8.3절, T3-49 | 과거 상세, 주소와 목록 페이지 보존 | 과거 실행과 2페이지 선택 후 자동 갱신, 숨김, 복귀, 수동 조회 | 통과 |
| 8장 공통 인증, T3-44 | 백그라운드 인증 중 화면 유지 | 인증 응답 지연, 503, 429 동안 상세와 2페이지 확인 | 통과 |
| 7.3절, T3-44 | 중복 주기 방지와 재조회 대기 | 느린 상태 조회 중 5초 추가 대기, 초와 HTTP 날짜 Retry-After 중 요청 0회 | 통과 |
| T3-43, T3-51 | 연결 오류를 중단 또는 0건으로 오인하지 않고 복구 | 상태, 목록과 상세 연결 실패 주입 후 다음 실제 GET으로 회복 | 통과 |
| T3-44 인증 종료 | 실제 쿠키 제거에 따른 서버 401 처리 | 로그인 화면 전환, 보호 상세 제거와 반복 조회 중지, DB 실행은 RUNNING 유지 | 통과 |
| T3-48~49, T3-51 기존 조회 | 목록 개수, 주소, 이전 응답, 빈 상태와 영역별 오류 유지 | 기존 브라우저 20건 회귀 | 통과 |

상태 전이는 실제 PostgreSQL 저장소와 잠금으로 준비한 합성 실행이다. 429, 연결 오류, 인증 지연 및 응답 사이 경쟁은 브라우저에서 해당 응답만 대체했다. 탭 상태는 `visibilityState`와 브라우저 이벤트를 재현했다. 실제 외부 수집을 새로 수행하거나 실제 DB 장애를 일으킨 검증으로 해석하지 않는다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
# apps/web에서 실행
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step26-browser/node_modules/playwright/index.mjs \
node --test --test-concurrency=1 \
  --test-skip-pattern='자동 갱신|숨긴 탭|느린 조회 중|429 (seconds|date)|자동 조회의 실제|상태 조회 사이' \
  test/admin-ingestion.live.mjs
# 신규 검증 실행
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step26-browser/node_modules/playwright/index.mjs \
node --test --test-concurrency=1 \
  --test-name-pattern='자동 갱신|숨긴 탭|느린 조회 중|429 (seconds|date)|자동 조회의 실제|상태 조회 사이' \
  test/admin-ingestion.live.mjs
# 프로젝트 루트에서 실행
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
node /tmp/step28-real.cjs
docker compose build web
docker compose up -d --no-deps --force-recreate web
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
node /tmp/step28-dev.mjs
node /tmp/step28-db-readback.cjs
node /tmp/step28-audit-dbs.cjs
node /tmp/step28-cleanup-db.cjs
docker compose ps web
git diff --check
```

| 검증 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| `admin-ingestion.live.mjs` | 신규 8건과 기존 20건 | E2E(전체 흐름 테스트) | 28건 중 28건 통과 (기존 20 + 신규 8, 두 실행 종료 코드 0) |
| `/tmp/step28-real.cjs` | 실제 보존 수집의 메뉴 진입, 수동 조회, 복귀와 주소 재진입 및 DB 대조 | 실제 API와 브라우저 | 통과 |
| `/tmp/step28-dev.mjs` | 재생성한 localhost:3000의 정상 로그인과 빈 실행 목록 | 실제 API와 브라우저 | 통과 |
| 전체 작업공간 타입 검사 | 공용 타입, API와 웹 타입 검사 | 정적 검사 | 통과 |
| 웹 이미지 빌드와 재생성 | 최신 코드의 개발 진입점 반영 | 빌드 및 실행 | 통과 |

첫 실행에서는 기본 선택 상태에서 현재 상태 조회가 실패하면 상세 오류 대신 기본 선택 안내가 표시돼 27건 중 1건이 실패했다. 기본 선택 여부를 실제 선택 ID로 구분하도록 수정하고 같은 연결 실패 흐름을 재검증했다. 최종 일괄 시도는 25건 통과 후 종료 신호(종료 코드 143)로 중단됐다. 기존 20건과 신규 8건을 분리해 다시 실행했다. 최종 로그는 `/tmp/step28-regression-final.log`, `/tmp/step28-refresh-final.log`, 중단된 일괄 로그는 `/tmp/step28-browser-final.log`, 최초 실패 로그는 `/tmp/step28-browser.log`다.

정상 흐름: 활성 실행을 읽은 뒤 확정 집계와 SUCCESS/COMMITTED 종료를 실제 GET으로 반영하고, 다음 5초 주기에도 요청 수가 늘지 않음을 확인했다. 실패 흐름: 마지막 상세와 목록을 유지하고 영역별 오류를 표시한 뒤 후속 GET으로 복구했다. 대기 중 수동 버튼과 복귀 조회도 Retry-After를 따른다.

## 4. DB 상태 변화

격리 DB 실행 전이 확인 SQL:

```sql
SELECT id, status, commit_outcome, result FROM ingestion_runs WHERE id = $1;
```

| 시점 | id (실행 ID) | status (결과) | commit_outcome (반영 여부) | result (확정 집계) |
|---|---|---|---|---|
| 변경 전 | 00d8aff1-1412-4900-8f4d-883deb4b19df | RUNNING | NOT_COMMITTED | NULL |
| 변경 후 | 00d8aff1-1412-4900-8f4d-883deb4b19df | SUCCESS | COMMITTED | 신규 7, 변경 2, 동일 0, 누락 1, 검수 생성 9, 검수 대체 2, 공개 조회수 갱신 3 |

최초 조회와 종료 반영의 수집 GET은 합계 6회였으며 종료 결과를 반영한 뒤 5.6초 동안 추가 요청이 없었다.

상태 전이를 저장소로 준비한 검증이며 화면은 GET으로만 이를 관측했다. 전체 읽기 결과와 요청 수는 `/tmp/step28-completion-evidence.json`에 있다.

실제 온통청년 보존 수집 DB에서 실행한 SQL:

```sql
SELECT id, trigger, status, stage, commit_outcome, result, failures,
       accepted_at, started_at, collected_at, finished_at, updated_at
FROM ingestion_runs ORDER BY accepted_at DESC LIMIT 5;
```

| 시점 | id (실행 ID) | status (결과) | commit_outcome (반영 여부) | 신규 / 변경 / 동일 / 누락 |
|---|---|---|---|---|
| 조회 전 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 3,998 / 0 / 0 / 0 |
| 조회 후 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 3,998 / 0 / 0 / 0 |

위 모든 SELECT 컬럼이 전후 동일하다. `collected_at`(수집 시각)은 `2026-11-26T12:42:25.730Z`, 화면 한국 시각은 2026-11-26 21:42:25다. 근거는 `/tmp/step28-real-evidence.json`이다.

개발 DB 조회 SQL:

```sql
SELECT 'ingestion_runs' AS table_name, count(*)::int AS count FROM ingestion_runs
UNION ALL SELECT 'source_policies', count(*)::int FROM source_policies
UNION ALL SELECT 'policy_reviews', count(*)::int FROM policy_reviews
UNION ALL SELECT 'policies', count(*)::int FROM policies;
```

| table_name (테이블 이름) | count (현재 행 수) |
|---|---|
| ingestion_runs | 0 |
| source_policies | 3,963 |
| policy_reviews | 1,056 |
| policies | 3,391 |

개발 DB의 합성 실행 추가나 기존 자료 삭제는 없다. 별도 합성 테스트 DB는 테스트 종료 시 정리했다. 중단된 실행의 임시 DB도 합성 실행 1건, 정책과 검수 0건 및 접속 세션 0개를 확인한 뒤 제거했고, DB 목록 재조회로 제거를 확인했다. 이번 중단된 실행의 임시 웹 빌드도 제거했다.

## 5. 입출력 타입과 실제 예시

기존 공용 타입을 그대로 사용한다.

```ts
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

| 필드 | 타입 | 한글 설명 | 실제 개발 웹 응답 |
|---|---|---|---|
| checkedAt | string | 서버 확인 시각 | 2026-11-28T07:32:59.899Z |
| isRunning | boolean 또는 null | 실제 실행 여부 | false |
| activityWarning | 코드 또는 null | 잠금 확인 경고 | null |
| currentRun | IngestionRunView 또는 null | 현재 실행 | null |
| lastRun | IngestionRunView 또는 null | 마지막 실행 | null |
| lastSuccessfulRun | IngestionRunView 또는 null | 마지막 정상 실행 | null |
| requestedRun | IngestionRunView 또는 null | 원래 요청의 접수 결과 | null |

입력: `GET /api/v1/admin/ingestion/status`

실제 개발 웹 출력:

```json
{
  "checkedAt": "2026-11-28T07:32:59.899Z",
  "isRunning": false,
  "activityWarning": null,
  "currentRun": null,
  "lastRun": null,
  "lastSuccessfulRun": null,
  "requestedRun": null
}
```

## 6. API 호출 결과

해당 없음. API 계약 변경이 없으며 실제 기존 GET 결과는 3~5절에 기록했다.

## 7. 화면 확인

| 확인 화면 | 캡처 경로 | 확인 내용 |
|---|---|---|
| 종료 자동 반영 | `.local/mvp3-step28/completed.png` | 최종 상태와 확정 집계 및 목록 반영 |
| 인증 재확인 중 | `.local/mvp3-step28/background-auth.png` | 지연된 인증 중 과거 상세와 목록 2페이지 유지 |
| 실제 보존 수집 데스크톱 | `.local/mvp3-step28/real-desktop.png` | 실제 수집 3,998건과 마지막 정상 시각 |
| 실제 보존 수집 모바일 | `.local/mvp3-step28/real-mobile.png` | 390px 가로 넘침 없음 |
| 개발 웹 | `.local/mvp3-step28/development.png` | 기존 계정 로그인 후 실제 빈 실행 목록 |

이미지는 Git에서 제외하는 로컬 검수 자료다. 개발 웹의 최신 컨테이너는 정상 상태다.

## 8. 남은 문제와 미검증 범위

- 웹 수집 접수와 미확정 requestId(요청 식별자) 처리는 Step 29~30 범위로 진행하지 않았다. T3-44와 T3-50 전체 완료를 주장하지 않으며 현재 조회 범위만 검증했다.
- 새 외부 수집, 실제 DB 장애 및 실제 운영체제의 탭 전환은 실행하지 않았다. 실제 보존 수집 자료와 실제 GET을 사용하고 오류와 탭 상태는 별도로 주입했다.
- `use-ingestion-queries.ts`는 기존 Ingestion 화면 안에서 조회와 갱신 수명을 소유한다. 페이지는 주소와 선택, 목록 컴포넌트는 표시와 페이지 조작을 맡는다. 새 패키지, API 계약, DB 스키마, 모듈 의존 관계 또는 제품 정책 변경은 없다.
- PLAN의 낡은 머리말 완료 상태도 현재 실제 결과에 맞췄다. SPEC 변경은 없어 SPEC_SUMMARY 추가 대상이 아니다.

핵심 코드 읽는 순서:

1. `apps/web/app/admin/ingestion/use-ingestion-queries.ts:refresh` — 모든 조회 완료 후 재예약, 숨김과 429 및 인증 종료 처리.
2. 같은 파일의 `loadStatus`, `loadDetail`, `loadList` — 현재 실행과 과거 선택 분리, 오래된 응답 무시와 마지막 데이터 보존.
3. `apps/web/app/admin/ingestion/page.tsx:IngestionPage`, `ingestion-run-list.tsx:IngestionRunList` — 주소 복원, 재조회와 영역별 표시 연결.
4. `apps/web/test/admin-ingestion.live.mjs` — 실제 조회 및 합성 상태 전이, 오류 주입 범위 확인.

## 9. 추천 커밋

- `feat(mvp3-step28): 수집 조회 자동 갱신과 탭 복귀 상태 보존`
