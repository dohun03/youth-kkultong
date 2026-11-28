# MVP 3 Step 26 검증 리포트

- 작성 시각: 2026-11-28 14:16 (한국 시각)
- Step 목표: 관리자가 CLI(명령행 실행)와 자동 수집의 현재 상태 및 기본 실행 결과를 웹에서 확인
- 실행 환경: Node.js 24.18.0, npm 11.16.0, PostgreSQL 17.11, 실제 NestJS와 Next.js 프로덕션 웹, Playwright 1.64.0

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | Step 26 범위 8개 확인 항목 충족, 후속 Step의 목록과 자동 갱신 및 웹 접수는 제외 |
| 테스트 | 브라우저 13건과 기존 HTTP 통합 38건, 총 51건 통과 |
| DB 상태 변화 | 실제 수집 보존 DB의 실행 요약은 조회 전후 동일, 개발 DB의 빈 기록 유지 |
| API 호출 | 실제 로그인과 웹 프록시를 통한 현재 상태 및 실행 상세 200 |
| 화면 확인 | 실제 온통청년 신규 3,998건, DB 반영 완료, 마지막 정상 수집 시각을 데스크톱과 390px에서 확인 |
| 미검증 범위 | 새 외부 수집 미실행, 기록 목록은 Step 27, 자동 갱신은 Step 28, 웹 접수는 Step 29~30 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A[실제 관리자 로그인] --> B[메뉴에서 수집 운영 진입]
  B --> C[GET 현재 상태 및 공용 응답 검사]
  C --> D{조회 결과}
  D -- 실패 --> E[수집 여부 확인 불가와 재조회 표시]
  D -- 성공 --> F[실제 실행 여부와 마지막 정상 수집 시각 표시]
  F --> G{현재 실행 또는 마지막 실행 존재}
  G -- 없음 --> H[실행 기록 없음]
  G -- 있음 --> I[해당 ID의 GET 상세 및 공용 응답 검사]
  I --> J[실행 결과 / DB 반영 여부 / 집계 / 안전한 실패 원인]
  I -- 실패 --> K[현재 상태 유지, 상세 영역 재조회]
  C -- 401 --> L[보호 화면 제거 후 로그인]
  I -- 401 --> L
```

웹은 기존 같은 출처 프록시와 쿠키 인증을 사용한다. 현재 상태 GET 안의 실제 잠금 확인 및 남은 실행 기록 정리는 Step 25의 기존 흐름을 유지한다. 상세 GET은 실행 기록만 읽는다. 화면에 새 트랜잭션 또는 잠금 처리를 추가하지 않았다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 8.3 메뉴와 현재 상태 | `/admin/ingestion`, 실제 수집 여부, 실행 ID와 방식, 시작 및 확인 단계 | 실제 메뉴 진입, DB 잠금을 유지한 CRON 접수 및 RUNNING 조회 | 통과 |
| 7.2, 8.3, T3-33 | 마지막 정상 실행의 collectedAt을 한국 시각으로 표시 | 실제 수집 보존 DB, HTTP와 화면 및 SELECT 대조 | 통과 |
| 8.3 기본 선택과 T3-51 중 빈 기록 | 현재 실행 우선, 없으면 마지막 실행, 기록 0건 | 실제 DB의 접수/종료 기록과 빈 DB | 통과 |
| 8.3, T3-35~37 중 표시 | 실행 결과와 DB 반영 증거, 일곱 확정 집계와 NULL 구분 | 실패+미반영, RUNNING+UNKNOWN, 실패+반영 완료, 중단+반영 완료 | 통과 |
| 8.3, T3-43 중 표시 | 잠금만 있음, 확인 불가, 조회 오류를 수집 대기로 오인하지 않음 | 실제 잠금, STATE_UNVERIFIED 및 503 응답 대체, 실제 재조회 복구 | 통과 |
| 7.2, T3-45 | 안전한 원인 코드를 고정 한국어로 변환 | 실제 API의 허용 코드, 미지 코드, HTML 원문을 넣은 손상 응답 거부 | 통과 |
| 8.3, T3-51 중 상세 오류 | 상세 404와 통신 오류를 현재 상태와 분리 | 오류 응답 대체 후 실제 상세 재조회, 현재 상태 유지 | 통과 |
| 8장 인증과 화면 사용성 | 401 보호 화면 제거, 작은 화면에서 정보 확인 | 최초 인증 뒤 쿠키 제거, 실제 재인증 401, 390px 가로 넘침 검사와 캡처 | 통과 |

T3 번호 전체를 인수한 의미는 아니다. 이번 Step에서는 조회 화면에 해당하는 표시와 진입 흐름을 검증했다. COMMIT(저장 확정) 응답 유실, 실제 프로세스 강제 종료와 외부 수집 오류의 시스템 전체 재현은 이전 수집 Step 및 후속 통합 검증과 구분한다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion.integration.spec.ts

cd apps/web
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step26-browser/node_modules/playwright/index.mjs \
node --test --test-concurrency=1 test/admin-ingestion.live.mjs

# 저장소 루트에서 실제 보존 수집 결과와 개발 웹을 각각 검증
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
node /tmp/mvp3-step26-real.cjs
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
node /tmp/mvp3-step26-dev.mjs

docker compose -f compose.yaml -f compose.local.yaml up -d --build web
git diff --check
```

| 테스트 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| `admin-ingestion.live.mjs` | 실제 로그인, 메뉴, 상태와 상세, 기본 선택, 빈 상태, 일곱 집계, NULL과 실패, 오류 복구, 401 및 390px | E2E(전체 흐름 검증) | 13/13 통과 |
| `admin-ingestion.integration.spec.ts` | 세 조회 API의 인증, 입력, 정렬과 페이지, 실제 잠금과 독립 CLI 및 HTTP 부팅 | 통합 | 38/38 통과 |
| 전체 타입 검사 | shared, API와 API 테스트, 웹 | 정적 검사 | 통과 |
| API 빌드 및 웹 이미지 빌드 | 실제 서버와 프로덕션 웹 소스 컴파일 | 빌드 | 통과 |
| 보존 수집 DB의 실제 웹 조회 | 로그인→메뉴→상태→상세→SELECT 전후 대조 | 실제 실행 | 통과 |
| 개발 컨테이너의 실제 웹 조회 | localhost:3000 로그인과 메뉴 진입, 실행 기록 없음 | 실제 실행 | 통과 |

- 정상 흐름: 실제 보존 DB의 `b661c964-d5fd-451a-9fb7-6098851029a8`을 기본 상세로 조회해 신규와 검수 생성 각각 3,998건, 나머지 집계 0건을 확인했다.
- 실패 흐름: 실패+반영 완료는 확정 집계를 보존하고 정리 실패 원인을 함께 표시했다. RUNNING+UNKNOWN의 result=NULL은 “건수 확인 불가”, INTERRUPTED는 실제 종료 시각 확인 불가로 표시했다.
- 오류 응답 본문과 원문 실패 문장은 화면에 출력하지 않는다. 공용 응답 스키마 검사 실패도 해당 조회 영역의 오류로 표시한다. 알 수 없는 허용 코드는 안전한 고정 문구로 표시한다.

브라우저 테스트는 매번 별도 `mvp3_step26_<UUID>` DB를 생성하고 실제 Migration(스키마 변경 기록)을 적용한다. 상태별 기록 준비에는 실제 잠금과 실행 저장소를 사용했다. 상태 확인 불가, 일부 HTTP 오류와 손상 응답만 브라우저 응답을 대체했으며, 이 자료를 실제 외부 수집 결과로 보지 않는다. 실제 온통청년 성공 결과의 별도 검증은 응답을 대체하지 않았다.

최초 브라우저 준비는 `libnspr4.so` 등 공유 라이브러리 누락으로 실패했다. 검증 도구, 필요한 라이브러리와 한글 글꼴을 `/tmp/mvp3-step26-browser/`에만 준비했다. 저장소 의존성과 시스템 설치는 변경하지 않았다. 첫 브라우저 실행의 인증 테스트 1건은 실제 쿠키를 유지한 채 업무 API만 401로 대체해 실패했다. 최초 인증 뒤 쿠키를 제거하도록 검증 준비를 고쳐 13건 모두 통과했다. 중간 실행은 도구 세션 종료 코드 143도 관측되어 재확인했고 최종 브라우저와 API 통합 실행의 종료 코드는 모두 0이었다.

출력은 `/tmp/mvp3-step26-typecheck.log`, `api-build.log`, `api-tests.log`, `web-live-final.log`, `docker-build.log`에 있다. 뒤 네 파일도 모두 `/tmp/mvp3-step26-` 접두사를 사용한다. 실제 보존 DB 증거는 `/tmp/mvp3-step26-real-evidence.json`, 개발 웹 증거는 `/tmp/mvp3-step26-dev-evidence.json`이다. `/tmp`는 임시 자료이고 이 리포트에 지속 보관할 핵심 값을 기록했다.

## 4. DB 상태 변화

실제 온통청년 수집 보존 DB `ingestion_verify_20261126_1795696665771`에 별도 HTTP 앱과 웹을 연결했다. 예약 실행은 이 검증 앱에서만 비활성화했으며 기존 환경설정과 개발 자료는 유지했다.

화면 진입 전후 실제로 실행한 조회:

```sql
SELECT id, trigger, status, stage, commit_outcome, result, failures,
       accepted_at, started_at, collected_at, finished_at, updated_at
FROM ingestion_runs
ORDER BY accepted_at DESC LIMIT 5;
```

| 시점 | id (실행 ID) | status (실행 결과) | commit_outcome (DB 반영 여부) | result (확정 집계) | failures (실패 원인) |
|---|---|---|---|---|---|
| 변경 전 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 | [] |
| 변경 후 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 | [] |

| 컬럼 | 한글 설명 | 조회 전후 실제 값 |
|---|---|---|
| trigger / stage | 실행 방식 / 마지막 단계 | CLI / COMPLETE |
| collected_at | 확정된 수집 시각 | 2026-11-26T12:42:25.730Z |
| finished_at / updated_at | 종료 시각 / 마지막 갱신 시각 | 2026-11-26T12:42:27.538Z |

SELECT의 모든 반환 컬럼을 전후 비교해 동일함을 확인했다. 개발 DB에는 현재 실행 기록이 0건이며 사용자 자료를 복사하거나 샘플 실행을 추가하지 않았다. 새 DB 스키마와 Migration 변경은 없다.

최종 정리 확인으로 실제 실행한 추가 조회:

```sql
SELECT count(*)::int AS execution_count FROM ingestion_runs;
SELECT datname FROM pg_database
WHERE datname LIKE 'mvp3_step26_%' OR datname LIKE 'mvp3_step25_%';
SELECT count(*)::int AS advisory_locks FROM pg_locks
WHERE locktype = 'advisory'
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database());
```

개발 실행 기록은 0건, 잔여 테스트 DB는 0개, 개발 DB의 Advisory Lock(중복 수집 방지용 세션 잠금)은 0개였다. 개발 web, api와 db 컨테이너는 모두 healthy(정상)이며 실제 보존 DB와 개발 웹의 최종 검증 종료 코드도 0이었다.

## 5. 입출력 타입과 실제 예시

타입 정의 (`packages/shared/src/admin-ingestion.ts`에서 그대로 발췌):

```ts
/** 접수와 상세 조회에서 공통으로 반환하는 실행 */
export interface IngestionRunResponse { run: IngestionRunView }

/** 잠금 상태, 최신 실행과 원래 웹 요청의 확인 결과 */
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
| isRunning | boolean 또는 null | 현재 실제 실행 여부 | false |
| lastSuccessfulRun.collectedAt | string 또는 null | 마지막 정상 수집 시각 | 2026-11-26T12:42:25.730Z → 한국 시각 2026. 11. 26. 21:42:25 |
| run.status | IngestionRunStatus | 실행 종료 결과 | SUCCESS → 정상 종료 |
| run.commitOutcome | IngestionCommitOutcome | 실제 DB 반영 증거 | COMMITTED → DB 반영 완료 |
| run.result | IngestionRunResult 또는 null | 확정 집계 또는 확인 불가 | 신규 3,998, 검수 생성 3,998 |

입력은 실제 로그인 후 메뉴에서 발생한 `GET /api/v1/admin/ingestion/status`, 이어서 `GET /api/v1/admin/ingestion/runs/b661c964-d5fd-451a-9fb7-6098851029a8`이다. 두 응답 모두 200이었다.

실제 상세 응답의 핵심 필드 발췌:

```json
{
  "run": {
    "id": "b661c964-d5fd-451a-9fb7-6098851029a8",
    "trigger": "CLI",
    "status": "SUCCESS",
    "stage": "COMPLETE",
    "commitOutcome": "COMMITTED",
    "result": {
      "counts": { "NEW": 3998, "CHANGED": 0, "UNCHANGED": 0, "MISSING": 0 },
      "reviewCreatedCount": 3998,
      "reviewSupersededCount": 0,
      "publicViewUpdatedCount": 0
    },
    "failures": [],
    "collectedAt": "2026-11-26T12:42:25.730Z",
    "finishedAt": "2026-11-26T12:42:27.538Z"
  }
}
```

개발 웹에서 받은 실제 상태 응답은 `isRunning=false`, `activityWarning=null`이고 currentRun, lastRun, lastSuccessfulRun, requestedRun이 모두 NULL이었다. 화면은 “수집 대기 중”, “정상 수집 기록 없음”, “실행 기록 없음”으로 표시했다.

## 6. API 호출 결과 (API가 바뀐 Step만)

해당 없음. 기존 API 계약은 유지했으며 실제 웹 호출 증거는 3~5절에 기록했다.

## 7. 화면 확인

| 확인 화면 | 캡처 경로 | 확인 내용 |
|---|---|---|
| 실제 수집 결과 데스크톱 | `.local/mvp3-step26/real-desktop.png` | 마지막 정상 수집 시각, 정상 종료와 DB 반영 완료, 3,998건 |
| 실제 수집 결과 390px | `.local/mvp3-step26/real-mobile.png` | 실행 ID와 일곱 집계, 가로 넘침 없음 |
| 개발 웹 | `.local/mvp3-step26/development.png` | localhost:3000의 실제 관리자 로그인과 메뉴, 빈 기록 |
| 실패+반영 완료 | `/tmp/mvp3-step26-committed-failure.png` | 확정 건수 보존과 연결 정리 실패 |
| 상태 조회 오류 | `/tmp/mvp3-step26-status-error.png` | 현재 수집 여부 확인 불가 및 재조회 |
| 작은 화면 실패 표시 | `/tmp/mvp3-step26-mobile.png` | 실패와 반영 여부 구분, 모든 정보 확인 |

`.local/` 캡처는 Git 제외 로컬 검수 자료다. 최종 웹 이미지를 재생성했고 `http://localhost:3000/admin/ingestion`에서 기존 관리자 계정으로 확인할 수 있다. 실제 3,998건 기록은 별도 보존 DB의 증거이며, 개발 화면의 빈 상태와 구분한다.

## 8. 남은 문제와 미검증 범위

- Step 26 범위의 미해결 기능 실패는 없다. 공통 메뉴, 페이지와 상세 및 표시 변환은 `apps/web/app/admin/` 아래 소유 화면에 배치했다.
- 실행 기록 목록, 페이지와 URL의 runId 선택 복원은 Step 27, 자동 갱신과 탭 복귀 및 Retry-After(재요청 가능 시각) 처리는 Step 28, 웹 실행 버튼과 접수는 Step 29~30에 남겼다. 현재 새로고침은 현재 상태를 다시 읽고 기본 실행 상세를 조회한다.
- 실제 외부 온통청년 재수집은 미실행이다. 기존 실제 성공 기록을 조회했으며 운영 DB를 초기화하거나 정책을 변경하지 않았다.
- API와 DB 및 공용 계약, 저장소 패키지 변경은 없다. SPEC 변경이 없어 SPEC_SUMMARY도 변경하지 않았다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `feat(mvp3-step26): 수집 운영 상태와 실행 상세 화면 연결`

## 10. 사용자 요청에 따른 화면 가독성 개선 (2026-11-28)

사용자 요청으로 Step 26 화면의 카드 구분, 글자 대비와 상태 표현을 개선했다. 조회, 기본 실행 선택, 오류 복구, 인증과 집계의 의미는 유지했다.

### 변경 내용과 동작

```text
수집 운영 제목과 새로고침
  → 현재 수집 상태 카드: 현재 상태 배지 + 현재 실행 정보 + 정상 수집 시각
  → 선택한 실행 상세 카드: 결과/반영 배지 + 실행 정보 + 확정 집계 + 실패 원인
```

| 요청 | 실제 변경 |
|---|---|
| 영역 분리 | 전체를 감싸던 단일 테두리를 제거하고 두 영역에 별도 테두리, 배경, 모서리와 20px 카드 간격 적용 |
| 값 가독성 | 라벨 13px, 일반 값 16px와 굵기 600, 주요 집계 28px로 구분. 날짜는 진한 색과 일정한 숫자 폭 적용 |
| 상태 강조 | 현재 상태를 카드 제목 옆 배지로 표시. 실행 결과와 DB 반영 배지는 상세 상단에 묶고 색상과 점, 문구로 상태 구분 |
| 빈 값 | 기록 없음, 현재 실행 없음과 실패 없음 등은 회색의 보통 굵기로 표시. 확인 불가는 기존 주의 의미 유지 |
| 간격과 집계 | 카드 안쪽 여백과 항목 사이 간격 확대. 주요 네 집계는 수치 타일, 보조 세 집계는 간결한 행으로 표시 |
| 모바일 | 한 열로 항목을 배치하고 주요 집계는 두 열, 보조 집계는 한 열로 표시 |

제품 변경 파일은 `ingestion/page.tsx`, `ingestion-run-detail.tsx`, `ingestion-display.tsx`와 `admin.css`다. 새 패키지, API, DB 스키마와 제품 정책 변경은 없다. 이번 개선을 위해 테스트를 추가하거나 기존 테스트의 기대값을 변경하지 않았다.

### 실행한 검증

```bash
npm run typecheck
cd apps/web
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step26-browser/node_modules/playwright/index.mjs \
node --test --test-concurrency=1 test/admin-ingestion.live.mjs

# 저장소 루트에서 실제 보존 수집 결과 확인
FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu \
node /tmp/mvp3-step26-ux-real.cjs

docker compose -f compose.yaml -f compose.local.yaml up -d --build --no-deps web
```

| 항목 | 결과 |
|---|---|
| 전체 타입 검사 | 통과, 종료 코드 0 |
| 기존 브라우저 검증 | 13/13 통과, 종료 코드 0. 실제 조회와 기본 선택, 빈 값, 실패와 확인 불가, 오류 복구, 401 및 390px 흐름 유지 |
| 실제 보존 수집 기록 | 정상 로그인과 메뉴 진입 후 두 조회 모두 200. 실제 신규 3,998건과 마지막 정상 수집 시각 일치 |
| DB 상태 변화 | 보존 DB 실행 요약 SELECT의 모든 컬럼이 화면 조회 전후 동일 |
| 화면 확인 | 1280px와 390px에서 카드 분리와 값 강조를 직접 캡처 확인. 390px 가로 넘침 없음 |
| 개발 웹 반영 | 새 웹 이미지 빌드와 재생성 통과. 기존 관리자 로그인 후 `localhost:3000/admin/ingestion`의 상태 조회 200과 빈 기록 확인, 검증 종료 코드 0 |

최종 Docker Compose 확인에서 web, api와 db는 모두 healthy(정상)였다. 개발 실행 기록은 0건이고 잔여 `mvp3_step26_` 검증 DB도 0개였다. 개발 자료와 별도 보존 DB를 유지했다.

이번 개선에서 API 통합 테스트는 재실행하지 않았다. 3절의 38건은 최초 Step 26 검증 결과다. API와 DB 코드는 변경하지 않았으며 이번에는 실제 웹 조회를 포함한 기존 브라우저 13건을 재실행했다.

| 화면 | 최신 캡처 경로 | 확인 내용 |
|---|---|---|
| 실제 결과 데스크톱 | `.local/mvp3-step26-ux/real-desktop.png` | 독립 카드, 제목 옆 현재 상태, 상세 상단 결과와 반영 배지, 네 가지 주요 집계 |
| 실제 결과 모바일 | `.local/mvp3-step26-ux/real-mobile.png` | 390px에서 읽을 수 있는 날짜와 실행 ID, 두 열 집계, 보조 수치 행 |
| 개발 웹 빈 기록 | `.local/mvp3-step26-ux/development.png` | 실제 localhost:3000의 카드 분리와 현재 대기 배지, 회색 빈 값과 빈 기록 안내 |

출력은 `/tmp/mvp3-step26-ux-typecheck.log`, `browser.log`, `real.log`, `real-evidence.json`, `web-build.log`에 보관했다. 모두 `/tmp/mvp3-step26-ux-` 접두사를 사용한다. 최신 캡처는 Git 제외 로컬 자료이며 7절의 최초 구현 캡처와 구분한다.

후속 기능의 범위는 8절과 동일하며 이번 화면 개선에서 미해결 기능 실패는 없다.

추천 커밋: `style(mvp3-step26): 수집 운영 카드와 데이터 가독성 개선`.


## 11. 발견된 화면 문제 수정과 전체 사례 재검수 (2026-11-28)

사용자가 앞선 사례 검수에서 발견한 문제의 수정, 총 집계, 라벨과 빈 시각 강조, 실패 원인 빨간 표시 및 절제된 아이콘 사용을 요청했다. 승인된 표시 변경을 SPEC 8.3절에 반영했다. API와 DB 및 패키지는 변경하지 않았다. SPEC_SUMMARY는 기존에 없어 새로 생성하지 않았다.

### 변경과 처리 흐름

```text
기존 상태/상세 GET → 상태별 대기 또는 종료 안내
 → 결과 배지와 실제 실패 원인(상단 빨간 영역)
 → 항목 라벨과 시각 정보
 → 네 정책 판정의 총 집계 + 세부/보조 집계
```

- 현재 상태와 실행 상세 제목에 배경과 경계가 있는 제목 영역, 제목 아이콘을 적용했다. 항목명은 굵은 배경 라벨로 구분했다.
- 실패가 있으면 원인을 상세 상단의 빨간 테두리, 배경과 글자로 표시한다. 실패가 없는 경우는 빨간 경고로 표시하지 않는다.
- 빈 시각과 ‘실제 종료 시각 확인 불가’도 굵은 테두리 라벨로 강조했다. 일반 날짜의 굵기는 낮춰 결과와 경쟁하지 않도록 했다.
- 현재 실행이 없으면 실행 방식, 시작 시각과 단계의 반복 빈 항목을 생략한다. 모바일 상세는 두 열을 사용해 중복 정보의 세로 공간을 줄인다.
- 총 집계는 신규+변경+동일+누락이며 보조 집계는 중복 합산하지 않는다. 일반 새 자료는 942+76+3,011+23=4,052건, 최대 허용값 네 개의 합은 8,589,934,588건, 확정 0건은 0건으로 표시했다.
- 긴 수치가 하나라도 있으면 주요 네 집계를 동일한 넓은 열로 전환하고 숫자 및 단위가 넘치지 않게 배치한다. 최종 태블릿 사진에서 발견한 단위 줄바꿈과 칸 폭 불균형도 같은 열 규칙으로 보완했다. 접수/실행 중 result=NULL은 집계 대기, 종료 후 NULL은 건수 확인 불가로 구분한다. 실제 DB 반영 상태 값은 유지한다.
- 아이콘은 카드 제목, 상태, 새로고침과 실패 안내에만 적용하고 문구를 함께 제공한다. 새로고침은 기존 공통 아이콘을 재사용했다.

### 검증 결과

| 항목 | 실제 결과 |
|---|---|
| 전체 타입 검사 | `npm run typecheck`, 종료 코드 0 |
| 실제 API와 웹의 기존 브라우저 검증 | `node --test --test-concurrency=1 test/admin-ingestion.live.mjs`, 13/13 통과, 종료 코드 0 |
| 웹 빌드와 반영 | `docker compose -f compose.yaml -f compose.local.yaml up -d --build --no-deps web`, 종료 코드 0 |
| 새 사례 캡처 | 14개 사례 × 1280/768/390px = 42장, 공용 응답 스키마 검사 및 표시 총 집계 대조 통과 |
| 큰 숫자와 배치 | 최대값, 5~6자리 열 전환 경계값 포함 42개 화면에서 가로 넘침 요소 0개 |
| 실제 보존 수집 조회 | 정상 로그인과 메뉴 진입으로 실제 3,998건 확인, DB SELECT의 모든 컬럼이 조회 전후 동일, 최종 종료 코드 0 |

새 UI 안내를 승인한 요청에 따라 기존 테스트의 접수/진행 중 집계 문구와 UNKNOWN 표시 기대값을 변경했다. NULL을 0건으로 바꾸지 않는 기존 검증은 유지한다. 이번 API 통합 테스트 재실행은 없으며, 최초 38건과 구분한다.

실제 보존 DB 검증의 최초 추가 세션은 종료 코드 143을 반환했다. 새 총 집계와 기존 세부 집계를 구분하도록 검증용 선택 영역을 명확히 하고 다시 실행한 최종 결과는 성공과 종료 코드 0이었다. 제품 동작을 검증 편의에 맞추지 않았다.

예시 캡처는 실제 개발 웹의 로그인 후 브라우저 조회 응답만 대체한다. DB에 예시 행을 넣지 않았다. 정상 응답은 공용 스키마를 통과하고 조회 오류 사례만 503을 반환한다. 실제 수집 보존 DB의 별도 검증은 응답 대체 없이 실행했다.

### 전체 사진과 증거

| 자료 | 경로 |
|---|---|
| 전체 압축 파일 | `.local/ingestion-screen-cases-v2.zip` |
| 개별 원본을 여는 갤러리 | `.local/ingestion-screen-cases-v2/index.html` |
| 한눈에 보는 비교 사진 | `.local/ingestion-screen-cases-v2/overview.png` |
| 42개 화면의 폭, 높이와 넘침 측정 | `.local/ingestion-screen-cases-v2/results.json` |
| 일반 정상 집계 | `.local/ingestion-screen-cases-v2/01-success-desktop.png` |
| 실패 강조와 모바일 | `.local/ingestion-screen-cases-v2/05-cleanup-failure-mobile.png` |
| 최대 집계 모바일 | `.local/ingestion-screen-cases-v2/11-large-counts-mobile.png` |
| 여러 실패와 미기록 시각 | `.local/ingestion-screen-cases-v2/12-many-failures-mobile.png` |
| 확정 0건 / 숫자 경계값 | 같은 폴더의 `13-zero-*`, `14-mid-counts-*` |

브라우저 검증 환경은 10절과 같은 임시 Playwright, 라이브러리와 글꼴을 재사용했다. 캡처 실행 파일은 `/tmp/ingestion-screen-cases-v2.mjs`, 결과는 `/tmp/ingestion-screen-cases-v2.log`다. 타입 검사, 브라우저, 빌드와 실제 수집 조회 로그는 각각 `/tmp/ingestion-final-typecheck.log`, `tests.log`, `build.log`, `real.log`이며 모두 `/tmp/ingestion-final-` 접두사를 사용한다.

제품 변경은 기존 `ingestion/` 세 파일과 `admin.css`다. 문서는 SPEC 8.3절, 이 리포트와 SUMMARY를 동기화했다. 후속 Step의 목록, 자동 갱신과 웹 시작 범위는 유지하며 새 패키지는 추가하지 않았다. 커밋은 실행하지 않았다.

추천 커밋: `feat(mvp3-step26): 수집 총 집계와 상태별 안내 및 화면 가독성 개선`.


## 12. 집계 영역의 크기와 간격 정리 (2026-11-28)

사용자 요청에 따라 총 집계를 제목 옆의 작은 중립색 표시로 옮겼다. 주요 숫자는 데스크톱 20px, 모바일 18px로 줄이고 신규/변경/동일/누락에 각각 파랑/보라/초록/주황의 옅은 배경을 적용했다. 보조 집계는 작은 테두리 상자 안에서 제목과 건수를 10px 간격으로 붙이고 숫자는 15px로 조정했다. 하단 안내 문구를 제거하고 합계 범위는 라벨 도움말에 남겼다. 중복된 집계 CSS(화면 스타일 규칙)는 하나의 구역으로 정리했다. 긴 숫자의 열 전환과 합계 계산은 유지한다.

변경은 `ingestion-run-detail.tsx`, `admin.css` 및 SPEC 8.3절과 완료 문서다. API와 DB 및 패키지 변경은 없다. 이번 변경은 표시 조정이므로 기존 API/브라우저 13건을 재실행하지 않았으며, 새 빌드의 정상 로그인 이후 14개 사례×3개 폭을 다시 캡처해 총 집계와 넘침을 검사했다.

실행 명령은 `npm run typecheck`, `docker compose -f compose.yaml -f compose.local.yaml up -d --build --no-deps web`와 기존 브라우저 환경에서 `node /tmp/ingestion-screen-cases-v3.mjs`다. 타입 검사와 웹 이미지 빌드가 통과했고 최종 개발 웹을 재생성했다. 42개 화면의 총 집계 대조 및 넘침 검사도 통과했다. 정상 집계의 데스크톱/모바일과 큰 수치 화면을 직접 캡처 확인했다.

최신 캡처와 측정은 `.local/ingestion-screen-cases-v3/`의 `index.html`, `results.json`과 개별 PNG에 있다. 타입/빌드 로그는 `/tmp/ingestion-compact-typecheck.log`, `/tmp/ingestion-compact-build.log`, 화면 검증은 `/tmp/ingestion-screen-cases-v3.log`다. 로컬 사진은 Git 제외 자료다. 예시 데이터는 브라우저에서만 표시하고 DB에 추가하지 않았다. 커밋은 실행하지 않았다.

추천 커밋: `style(mvp3-step26): 집계 배치와 크기 및 색상 정리`.
