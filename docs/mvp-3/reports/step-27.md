# MVP 3 Step 27 검증 리포트

- 작성일: 2026-11-28 (한국 시각)
- 목표: 실행 기록 목록, 페이지와 상세 선택을 연결하고 선택 주소를 복원
- 환경: Node.js 24.18.0, PostgreSQL 17.11, 실제 NestJS, Next.js 프로덕션 웹 및 Playwright 1.64.0

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| 선행 커밋 | 사용자 명시 요청에 따라 Step 26 전체를 `b110754`로 커밋, 이후 작업 트리 깨끗함 확인 |
| SPEC 충족 | 7.1절, 8.3절의 Step 27 범위 구현 |
| 테스트 | 신규 목록 7건과 기존 화면 13건, 총 20건 통과 |
| DB 상태 변화 | 예시 실행은 격리 DB에만 준비. 실제 보존 수집 DB는 조회 전후 동일 |
| 실제 API | 실제 로그인 후 현재 상태, 목록과 상세 200, 없는 UUID 상세 404 |
| 화면 | 데스크톱과 390px에서 선택 강조와 목록/상세 연결 확인 |
| 범위 | 자동 갱신과 탭 복귀는 Step 28, 웹 수집 시작은 Step 29~30 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A[관리자 로그인과 화면 진입] --> B[현재 상태 GET]
  A --> C[기록 첫 페이지 GET]
  A --> D{주소에 runId 있음}
  D -- 있음 --> E[주소 ID 상세 GET]
  D -- 없음 --> B
  B --> F[현재 또는 마지막 실행을 기본 선택]
  F --> E
  C --> G[페이지와 실행 상태 및 반영 상태 표시]
  G --> H[행 선택과 주소 기록]
  H --> E
  G --> I[페이지 이동은 상세 선택 유지]
  E --> J[결과와 집계 표시, 이전 선택의 늦은 응답 무시]
  E -- 404 또는 조회 실패 --> K[상세 영역 안내와 재조회]
  C -- 조회 실패 --> L[목록 영역 안내와 재조회]
```

API의 기존 인증과 상태 확인 및 잠금 경계를 재사용한다. 웹에서 새 트랜잭션이나 잠금을 추가하지 않았다. 조회 오류를 빈 목록으로 바꾸지 않는다.

## 2. SPEC 대비 확인

| 항목 | 확인 방법 | 결과 |
|---|---|---|
| T3-48, 7.1 | 실제 혼합 실행 42건, 20/50/100건 조회, 접수 시각 기준 서버 순서와 페이지 항목 확인 | 통과 |
| T3-49, 8.3 | 과거 선택, 페이지 이동과 전체 새로고침, 주소 재진입 및 뒤로/앞으로 이동, 현재 실행 상단 유지 | 통과 |
| T3-49 늦은 응답 | 이전 상세 응답을 지연시킨 동안 새 실행을 선택하고 늦은 응답 해제 | 통과 |
| T3-51 | 실제 빈 기록, 초과 페이지의 한 번 복구, 목록 오류와 재조회, 실제 상세 404 및 잘못된 UUID | 통과 |
| 인증과 표시 | 401 로그인 이동, 기존 실행 결과와 반영/NULL 집계 유지, 모바일 가로 넘침 없음 | 통과 |

T3-49의 탭 복귀 후 조회와 자동 갱신은 Step 28에 남긴다. 이번에는 주소 복원, 선택 보존과 늦은 응답 경계를 검증했다.

## 3. 테스트 결과

실행 명령:

```bash
npm run typecheck
# apps/web에서 FONTCONFIG_FILE, LD_LIBRARY_PATH와 PLAYWRIGHT_MODULE을 기존 임시 검증 경로로 지정
node --test --test-concurrency=1 --test-name-pattern='실제 혼합|선택 주소|느린 이전|없는 ID와|목록 오류는|총 건수가|모바일 실제' test/admin-ingestion.live.mjs
node --test --test-concurrency=1 --test-skip-pattern='실제 혼합|선택 주소|느린 이전|없는 ID와|목록 오류는|총 건수가|모바일 실제' test/admin-ingestion.live.mjs
# 저장소 루트에서 같은 브라우저 환경 적용
node /tmp/step27-real.cjs
node /tmp/step27-dev.mjs
docker compose -f compose.yaml -f compose.local.yaml up -d --build --no-deps web
git diff --check
```

브라우저 환경은 `FONTCONFIG_FILE=/tmp/mvp3-step26-browser/fonts.conf`, `LD_LIBRARY_PATH=/tmp/mvp3-step26-browser/libs/usr/lib/x86_64-linux-gnu`, `PLAYWRIGHT_MODULE=/tmp/mvp3-step26-browser/node_modules/playwright/index.mjs`다. 시스템 설치나 패키지 추가는 없다.

| 검증 | 종류 | 결과 |
|---|---|---|
| 실제 혼합 42건, 선택과 페이지/주소/새로고침, 상단 현재 실행 유지, 20/50/100 | E2E(전체 흐름) | 통과 |
| 주소 직접 진입, 뒤로/앞으로 이동 | E2E | 통과 |
| 이전 상세 지연 응답 무시 | E2E, 지연 응답만 대체 | 통과 |
| 실제 없는 UUID 404와 잘못된 주소, 목록 선택 복구 | E2E | 통과 |
| 목록 503 후 재조회, 상세 및 현재 상태 보존 | E2E, 오류 응답만 대체 | 통과 |
| 초과 페이지에서 마지막 유효 페이지로 한 번 복구 | 브라우저, 건수 축소 응답 대체 | 통과 |
| 실제 모바일 목록의 행 선택과 가로 넘침 없음 | E2E | 통과 |
| 기존 상태/상세/인증/집계/실패/보안 화면 13건 | E2E | 통과 |
| 전체 타입 검사와 웹 이미지 빌드 | 정적 검사/빌드 | 통과 |

전체 묶음 최초 실행은 새 모바일 사례 완료 전에 도구 세션 종료 코드 143으로 중단됐다. 신규 7건과 기존 13건으로 나눈 최종 결과는 각각 모두 통과 및 종료 코드 0이다. 최초 명령은 실행 위치를 루트로 지정해 테스트 경로를 찾지 못했고 올바른 웹 위치에서 다시 실행했다. 제품이나 테스트 기대값은 낮추지 않았다.

격리 DB의 준비에는 기존 실제 잠금과 저장소를 사용했다. 실제 목록과 상세 조회, 서버 정렬 및 인증은 응답을 대체하지 않았다. 오류/페이지 축소/지연 사례만 응답을 대체하며 이를 실제 외부 수집으로 간주하지 않는다. 실제 보존 수집 조회는 별도 검증했다.

출력: `/tmp/step27-typecheck.log`, `new-tests.log`, `regression.log`, `web-build.log`, `real.log`, `dev.log`. 모두 `/tmp/step27-` 접두사다. API 코드를 변경하지 않아 기존 HTTP 통합 38건을 다시 실행하지 않았다.

## 4. DB 상태 변화

실제 온통청년 수집 보존 DB `ingestion_verify_20261126_1795696665771`에 별도 API와 실제 웹을 연결해 로그인 → 메뉴 → 목록 행 선택 → 주소 확인 → 상세 재조회 후 다음 SQL을 전후 비교했다.

```sql
SELECT id, trigger, status, stage, commit_outcome, result, failures,
       accepted_at, started_at, collected_at, finished_at, updated_at
FROM ingestion_runs ORDER BY accepted_at DESC LIMIT 5;
```

| 시점 | id (실행 ID) | status (실행 결과) | commit_outcome (반영 여부) | result (집계) |
|---|---|---|---|---|
| 전 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 |
| 후 | b661c964-d5fd-451a-9fb7-6098851029a8 | SUCCESS | COMMITTED | 신규 3,998, 검수 생성 3,998, 나머지 0 |

모든 SELECT 반환 컬럼은 동일했다. collected_at(정상 수집 시각)은 `2026-11-26T12:42:25.730Z`다. DB 스키마와 Migration(스키마 변경 기록)은 변경하지 않았다. 테스트 기록은 각 실행의 별도 DB에서만 준비했고 개발 자료에 복사하지 않았다. 중단된 최초 검증 DB에는 합성 WEB/SUCCESS와 CRON/FAILED 각 1건 및 정책 0건만 남았음을 확인하고 제거했다. 최종 잔여 테스트 DB는 0개, 개발 실행 기록은 0건이다. web, api와 db는 모두 healthy(정상)였다. 실제 SELECT와 응답 전체 증거는 `/tmp/step27-real-evidence.json`에 있다.

## 5. 입출력 타입과 실제 예시

기존 공용 타입을 그대로 사용한다.

```ts
export interface IngestionRunListQuery { page?: number; limit?: number }
export interface IngestionRunListResponse {
  items: IngestionRunView[];
  pagination: Pagination;
}
```

실제 목록 요청: `GET /api/v1/admin/ingestion/runs?page=1&limit=20`

| 필드 | 타입 | 한글 설명 | 실제 값 |
|---|---|---|---|
| pagination.page | number | 현재 페이지 | 1 |
| pagination.limit | number | 표시 개수 | 20 |
| pagination.total | number | 전체 실행 건수 | 42 |
| pagination.totalPages | number | 전체 페이지 수 | 3 |
| items | IngestionRunView[] | 실제 실행 항목 | 첫 페이지 20건, 마지막 페이지 2건 |

첫 페이지 실제 응답 발췌(최대 3행):

| id (실행 ID) | trigger (방식) | status (결과) | commitOutcome (반영 여부) |
|---|---|---|---|
| bf3adae9-6487-4a2f-bd89-f2469c060eb5 | CLI | RUNNING | NOT_COMMITTED |
| a5c270c4-0ca6-446c-b2b9-88e35e719f42 | CRON | SUCCESS | COMMITTED |
| 40448129-598e-433d-8727-af81aa27d8f7 | CLI | FAILED | NOT_COMMITTED |

선택한 과거 실행은 `f5501be4-d96f-4f2c-9e2a-476f8b2e844c`, 상단 현재 실행은 `bf3adae9-6487-4a2f-bd89-f2469c060eb5`다. 두 값을 분리해 페이지 이동과 새로고침에서도 보존했다. 전체 응답은 `/tmp/step27-list-evidence.json`에 있다.

## 6. API 호출 결과 (API가 바뀐 Step만)

해당 없음. 기존 세 GET 계약을 그대로 사용하며 실제 호출은 3~5절에 기록했다.

## 7. 화면 확인

| 화면 | 캡처 경로 | 확인 |
|---|---|---|
| 실제 보존 수집 데스크톱 | `.local/mvp3-step27/real-desktop.png` | 실제 목록과 기본 상세, 마지막 정상 시각 |
| 실제 보존 수집 모바일 | `.local/mvp3-step27/real-mobile.png` | 목록의 세로 배치, 선택 강조, 가로 넘침 없음 |
| 혼합 기록 페이지 | `/tmp/step27-list-desktop.png` | 42건 혼합 목록, 과거 선택과 현재 실행 분리 |
| 실제 혼합 모바일 | `/tmp/step27-list-mobile.png` | 선택한 행과 상세 연결 |
| 개발 웹 빈 기록 | `.local/mvp3-step27/development.png` | 실제 localhost:3000 로그인 후 빈 목록 |

사진은 Git 제외 로컬 검수 자료다. 개발 웹은 새 빌드로 재생성해 `http://localhost:3000/admin/ingestion`에서 확인할 수 있다.

## 8. 남은 문제와 후속 검토

- 목록은 Ingestion 화면 소유의 별도 컴포넌트이며 페이지/목록 오류와 상세 선택을 분리한다. 주소는 표준 브라우저 History API(주소와 탐색 이력 관리)를 사용하고 뒤로/앞으로 이동도 복원한다.
- 자동 갱신, 탭 복귀와 Retry-After(재조회 가능 시각) 처리 고도화는 Step 28, 웹 시작은 Step 29~30에 남겼다. 현재 Step의 미해결 기능 실패는 없다.
- 새 API, DB, 패키지 또는 제품 정책 변경은 없다. SPEC 변경은 없어 SPEC_SUMMARY를 추가하지 않았다. Step 27 변경은 미커밋 상태로 남긴다.

## 9. 추천 커밋

- `feat(mvp3-step27): 수집 실행 기록 목록과 선택 주소 복원 연결`
