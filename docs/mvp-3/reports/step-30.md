# MVP 3 Step 30 검증 리포트

- 작성일: 2026-11-30 (사용자 시간대 Asia/Seoul 기준)
- Step 목표: 수집 시작 버튼과 미확정 요청의 접수 재확인 연결
- 실행 환경: Node.js v24.18.0, PostgreSQL 17.11, 실제 Next.js 프로덕션 웹과 Chromium, Docker Compose

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN 완료 조건 | 3개 모두 충족 |
| 테스트 | 브라우저 47건, 실제 외부 수집 1건, HTTP(웹 요청) 회귀 59건, 총 107건 통과 |
| DB 상태 변화 | 실제 외부 수집의 격리 DB에서 원본과 검수 대기 각각 3,997건 생성, 공개 0건 |
| 개발 환경 | localhost:3000 실제 로그인과 메뉴 진입, 시작 버튼 활성화 확인. 개발 DB 건수 전후 동일 |
| 미검증 범위 | 세 실행 경로의 모든 선점 순서 및 프로세스 강제 종료/재시작 조합은 Step 31 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A[서버 상태 확인 후 수집 시작] --> B[요청 ID 생성 또는 기존 ID 재사용]
  B --> C{세션 저장과 읽기 확인}
  C -- 실패 --> D[POST 없이 저장 오류 안내]
  C -- 성공 --> E[접수 POST 한 번 전송, 최대 15초 대기]
  E -- 202 또는 200 --> F[해당 실행 상세 선택, 목록 첫 페이지 갱신]
  E -- 응답 유실 또는 409 --> G[같은 ID로 상태 조회]
  F --> G
  G --> H{원래 요청 확인}
  H -- 미접수 또는 다른 실행 --> I[ID 보존, 5초 간격 최대 12회와 수동 재조회]
  H -- 실행 중 또는 반영 불명 --> J[ID 보존]
  H -- 종료와 반영 확정 --> K[저장값 정리]
  I --> L[서버 유휴 확인 후 명시적으로 같은 ID 재시도]
  L --> E
```

서버의 공통 수집 잠금, 정책 저장과 실행 증거의 동일 트랜잭션 경계는 Step 29 구현을 그대로 사용한다. 브라우저의 연결 종료와 접수 응답 유실은 서버 작업을 취소하거나 새 POST를 자동 생성하는 근거가 되지 않는다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 8.3 수집 실행, T3-28~29 | 서버 유휴 확인, 중복 클릭 방지, 상세와 첫 페이지 연결 | 실제 버튼의 중복 클릭과 접수 API 및 DB 대조 | 통과 |
| 8.3 미확정 ID, T3-30 | POST 전 저장, 새로고침과 재진입 및 재로그인 복구 | 저장 시점 관측, 응답 유실과 인증 만료 재현 | 통과 |
| 8.3 미확정 ID, T3-30 | NULL, 일시적 409, 다른 CLI/Cron 결과에서 원래 ID 보존 | 실제 잠금의 CLI/Cron 합성 기록과 응답 장애, 자동 POST 0건 확인 | 통과 |
| 8.3 접수 재확인 | 12회 이후 자동 확인 중지, 수동 조회와 같은 ID 재시도 | 브라우저 시계 제어와 실제 API 요청 수 및 본문 대조 | 통과 |
| 8.3 종료 판정 | 같은 요청의 종료 및 반영 확정에서만 정리, UNKNOWN 보존 | FAILED/INTERRUPTED와 두 확정 반영 상태, UNKNOWN 및 정리 오류 | 통과 |
| 8.3 진행 갱신, T3-44, T3-50 | 과거 상세 유지, 인증 종료 시 화면 제거와 ID 보존 | 기존 28건 회귀와 접수 브라우저 검증 | 통과 |
| 8.3 실제 수집 | 정상 로그인 → 메뉴 → 버튼 → 외부 수집 → 종료 집계 | 실제 온통청년 응답과 격리 PostgreSQL SELECT | 통과 |

## 3. 테스트 결과

실행 명령 (프로젝트 루트, 브라우저 명령은 apps/web에서 실행):

```bash
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-start.integration.spec.ts test/admin-ingestion.integration.spec.ts
# 브라우저 도구와 공유 라이브러리는 프로젝트 패키지 변경 없이 /tmp에 준비
export FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf
export LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu
export PLAYWRIGHT_MODULE=/tmp/mvp3-step30-browser/node_modules/playwright/index.mjs
export PLAYWRIGHT_EXECUTABLE_PATH=/home/leenohoon/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell
node --test --test-concurrency=1 test/admin-ingestion.live.mjs
node --test --test-concurrency=1 --test-name-pattern='수집 접수: 시작 버튼' test/admin-ingestion.live.mjs
STEP30_REAL=1 node --test --test-concurrency=1 --test-name-pattern='실제 온통청년' test/admin-ingestion.live.mjs
```

| 검증 | 종류 | 결과 |
|---|---|---|
| 기존 수집 조회와 신규 접수 브라우저 흐름 | E2E(전체 흐름 테스트) | 47건 통과, 실제 외부 수집 1건은 별도 실행으로 분리 |
| 실제 온통청년 시작 버튼 수집 | 실제 외부 연동 E2E | 1건 통과 |
| 기존 접수와 조회 HTTP API | 통합 | 59건 통과 |
| 전체 타입 검사, API 빌드와 웹 컨테이너 빌드 | 정적 검사와 빌드 | 통과 |
| 공백 검사 | git diff --check | 통과 |

전체 브라우저 실행은 46건 통과와 1건 실패 및 별도 외부 수집 1건 제외로 종료했다. 실패한 1건은 시작 버튼 시나리오의 준비 단계에서 최초 목록 응답과 페이지 이동 응답을 혼동한 대기 문제였다. 첫 목록의 실제 표시를 기다리도록 수정한 뒤 같은 기대값으로 해당 1건을 재실행해 통과했다. 제품 코드는 이 재실행 전에 바꾸지 않았다. 최종 판정은 중복을 제외한 47건 통과다.

일반 브라우저 검증은 실제 로그인, Next.js 프록시와 PostgreSQL을 사용하며, 수집 보류 및 실패 응답만 대체했다. NULL의 12회 한도에는 브라우저 시계를 제어했고 실제 요청 횟수와 동일 ID를 대조했다. CLI/Cron의 진행 상태와 종료 조합은 실제 잠금과 저장소로 만든 합성 기록이다. 해당 명령이나 예약기를 직접 실행한 경쟁 검증은 Step 31에 남았다. 실제 외부 수집은 대체 응답 없이 별도 프로세스에서 수행했다. 중복 실행 횟수는 합산하지 않았다.

초기 실행은 자동 승인 검토에서 초기화 대상의 DB 격리 근거 부족으로 거부됐다. CREATE한 임의 DB 이름과 current_database()가 같고 개발 DB와 다른지 검사한 뒤에만 초기화하도록 보호 검사를 추가했고 재실행이 승인됐다. 준비 코드의 가져오기 누락, 브라우저 버전과 공유 라이브러리 부족을 해결했다. 최초 접수 검증에서 인증 자동 전환과 접수 메시지 갱신이 테스트의 다음 동작보다 먼저 일어나 대기에 실패한 2건은 실제 인증 전환 및 접수 대기 종료를 기다리도록 고쳐 재검증했다. 요구사항과 기대 결과를 낮추지 않았다.

전체 로그와 실제 관측값:

- `/tmp/mvp3-step30-browser-final.log`, `/tmp/mvp3-step30-browser-start-final.log`, `/tmp/mvp3-step30-real.log`, `/tmp/mvp3-step30-http.log`
- `/tmp/step30-browser-collection.json`, `/tmp/step30-real-browser.json`
- `/tmp/mvp3-step30-typecheck.log`, `/tmp/mvp3-step30-api-build.log`, `/tmp/mvp3-step30-container-build.log`
- `/tmp/step30-development-before.json`, `/tmp/step30-development-after.json`, `/tmp/step30-development-browser.json`

## 4. DB 상태 변화

별도 생성한 `mvp3_step30_<임의 UUID>` DB에서 확인했고 검증 종료 후 해당 DB만 정리했다. 개발 DB와 기존 보존 자료는 수정하지 않았다. 종료 후 pg_database의 mvp3_step30_% 조회 결과는 0행이었고 `/tmp/step30-db-cleanup.json`에 보관했다. API나 DB 스키마 변경은 없다.

실행한 조회 (각 테이블은 최대 5행):

```sql
SELECT current_database() AS database;
SELECT (SELECT count(*)::int FROM ingestion_runs) AS runs,
       (SELECT count(*)::int FROM source_policies) AS sources,
       (SELECT count(*)::int FROM policy_reviews) AS reviews,
       (SELECT count(*)::int FROM policies) AS public;
SELECT id, status, commit_outcome, result FROM ingestion_runs WHERE id = $1;
SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5;
SELECT id, status, raw_snapshot->>'plcyNm' AS title FROM policy_reviews ORDER BY id LIMIT 5;
```

실제 외부 수집 전후:

| 시점 | runs (실행) | sources (원본) | reviews (검수) | public (공개) |
|---|---:|---:|---:|---:|
| 전 | 0 | 0 | 0 | 0 |
| 후 | 1 | 3997 | 3997 | 0 |

실행 테이블의 실제 행:

| id (실행 ID) | status (실행 상태) | commit_outcome (DB 반영 여부) | NEW (신규 건수) |
|---|---|---|---:|
| bf6f206d-e118-45c7-bb73-430e172facc4 | SUCCESS | COMMITTED | 3997 |

원본 테이블의 실제 행:

| external_id (외부 정책 ID) | title (정책명) |
|---|---|
| 20240109005400100001 | 신생아 특례 구입·전세대출 |
| 20240109005400100002 | 청년전용 저리대출상품 운영 |
| 20240109005400100003 | 주거안정월세대출 |
| 20240109005400100004 | 신혼부부 전용 전세자금 |
| 20240109005400100005 | 청년전용 보증부 월세대출 |

검수 테이블의 실제 행:

| id (검수 ID) | status (검수 상태) | title (정책명) |
|---|---|---|
| 00057387-faed-4082-a110-9b3aafae62e4 | PENDING | 경기도 장애인 누림통장 |
| 0023eaa6-5b8b-4dd2-be4c-4fdd67b9e930 | PENDING | 백합 청년희망주택 건립 |
| 004f72e9-11f9-4852-8406-ce205c530ca2 | PENDING | 경기도 청년참여기구 운영 |
| 00505804-fd9d-4aac-8545-dd8a2262ccaa | PENDING | 기후동행카드(청년할인 서비스) |
| 00693b47-6894-4946-8cb2-a3e79da206e0 | PENDING | 나도 창청인 양성 및 청년층 숙박비 지원 |

개발 DB는 반영 전후 실행 0건, 활성 실행 0건, 원본 3,963건, 검수 1,056건, 공개 3,391건으로 동일했다.

## 5. 입출력 타입과 실제 예시

기존 공용 계약을 그대로 사용한다.

```ts
/** 웹 수집 접수의 중복 방지 식별자 */
export interface IngestionRunRequest { requestId: string }

/** 접수와 상세 조회에서 공통으로 반환하는 실행 */
export interface IngestionRunResponse { run: IngestionRunView }
```

| 필드 | 타입 | 한글 설명 | 실제 값 |
|---|---|---|---|
| requestId | string | 재확인과 명시적 재시도에 재사용하는 요청 ID | f228d1e7-ab80-4210-bbec-a8543a1c6318 |
| run.id | string | 서버가 접수한 실행 ID | bf6f206d-e118-45c7-bb73-430e172facc4 |
| run.status | IngestionRunStatus | 실행 결과 | ACCEPTED → SUCCESS |
| run.commitOutcome | IngestionCommitOutcome | 정책 저장 확정 여부 | NOT_COMMITTED → COMMITTED |

실제 버튼이 전송한 입력:

```json
{
  "requestId": "f228d1e7-ab80-4210-bbec-a8543a1c6318"
}
```

실제 종료 조회와 SELECT로 확인한 출력의 핵심 필드:

```json
{
  "id": "bf6f206d-e118-45c7-bb73-430e172facc4",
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

API 계약 변경은 없다. 위 실제 브라우저 흐름에서 기존 접수 POST의 202, 상태와 상세 조회의 200 및 동일 요청의 종료 집계를 확인했다. 일반 검증에서는 일시적 409와 응답 유실, 15초 제한 후 같은 ID 확인을 재현했다. 오류 응답 원문은 표시하지 않는다.

## 7. 화면 확인

| 화면 | 캡처 경로 | 확인 내용 |
|---|---|---|
| 접수 완료와 실행 중 | `.local/mvp3-step30/accepted.png` | 요청 ID 보존, 웹 실행과 첫 페이지의 선택 행 |
| 확정 결과 | `.local/mvp3-step30/completed.png` | 종료와 DB 반영 및 집계 |
| 모바일 미확정 요청 | `.local/mvp3-step30/pending-mobile.png` | 가로 넘침 없는 원래 요청 확인과 동일 ID 재시도 |
| 실제 외부 수집 완료 | `.local/mvp3-step30/real-completed.png` | 실제 신규 3,997건, 정상 종료와 반영 완료 |
| 개발 환경 | `.local/mvp3-step30/development.png` | localhost:3000 정상 로그인, 메뉴와 시작 버튼 |

반영과 확인 명령:

```bash
docker compose -f compose.yaml -f compose.local.yaml build api web
docker compose -f compose.yaml -f compose.local.yaml up -d api
docker compose -f compose.yaml -f compose.local.yaml up -d --no-deps --force-recreate web
FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu node /tmp/mvp3-step30-development.mjs
node /tmp/mvp3-step30-dev-readback.cjs /tmp/step30-development-after.json
```

기존 로컬 로그인 자료를 메모리로만 읽어 실제 로그인했다. 인증값은 출력하지 않았고 개발 환경의 수집 시작 버튼은 누르지 않았다. 웹, API와 DB의 상태는 모두 정상이다.

## 8. 남은 문제와 미검증 범위

- Step 30 범위의 미해결 실패는 없다.
- 실제 전원 차단이나 물리 DB 장애는 재현하지 않았다. 세 수집 경로의 모든 선점 순서와 강제 종료 및 재시작 조합은 Step 31 범위다.
- API, DB 스키마, Migration(스키마 변경 기록), 모듈 의존과 프로젝트 패키지는 변경하지 않았다. SPEC 변경이 없어 SPEC_SUMMARY는 변경하지 않았다.
- 새 요청 처리는 기존 웹 수집 폴더의 `use-ingestion-request.ts`에 배치했다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `feat(mvp3-step30): 수집 시작과 미확정 요청 접수 재확인 연결`

핵심 코드 읽는 순서:

1. `use-ingestion-request.ts`: restore → submit → observeStatus. 저장 선행, 같은 ID와 종료 확정 조건 확인.
2. `use-ingestion-queries.ts`: loadStatus → schedule. 현재 상태와 원래 요청을 한 조회로 확인하고 반복 주기를 공유.
3. `page.tsx`: canSubmit → start. 서버 유휴 상태의 실행 허용과 상세 선택 및 첫 페이지 갱신.
