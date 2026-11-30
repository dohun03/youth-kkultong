# MVP 3 Step 33 검증 리포트

- 작성 시각: 2026-11-30 18:27 KST(한국 표준시)
- Step 목표: 실제 공개 및 관리자 웹에서 핵심 흐름과 오류 회복을 최종 인수
- 실행 환경: Node.js 24.18.0, PostgreSQL 17.11, 실제 NestJS API와 Next.js 프로덕션 프록시, 설치된 Chromium
- 상태: Step 33 완료. Step 34의 복원과 전환 재현 및 Step 35의 대상 적용은 미실행

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN 완료 조건 | 실제 API·격리 DB의 연결 흐름과 공개·모바일·키보드·인증·오류 회복, 2개 충족 |
| 웹 검증 | 중복과 상위 실행기 제외 265건 통과: 관리자 260, 공개 4, 실제 외부 연결 인수 1 |
| 실제 외부 수집 | 시작 버튼 → 202 → 80페이지 → 원본·검수 후보 각각 3,997건, SUCCESS/COMMITTED |
| 연결 검수 | 2페이지 복원 → 승인 2건·거절 2건 → 공개 2건 → 기록 선택 → 통신 복구 → 실제 401 후 재로그인 |
| 개발 데이터 | 5개 테이블의 건수와 전체 행 해시 동일 |
| 타입 검사·API 빌드·구문·공백 검사 | 통과 |
| 미검증 범위 | 백업 복원과 운영 전환 및 대상 환경 첫 수집은 Step 34~35 |

Step 32 완료와 깨끗한 작업 트리, PLAN과 SPEC 및 구현의 일치를 확인했다. 제품 소스, API 계약, DB 스키마, 패키지와 환경 파일은 변경하지 않았다. 기존 수집 브라우저 검증 파일에 실제 외부 호출을 사용하는 연결 인수 1건을 추가했다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[실제 로그인과 수집 시작 버튼] --> B[requestId 보관과 202 접수]
  B --> C[실제 외부 80페이지 수집]
  C --> D[원본·후보·실행 증거를 같은 트랜잭션으로 확정]
  D --> E[2페이지 탐색·상세 복귀·새로고침]
  E --> F[확인 모달에서 2건 승인·2건 거절]
  F --> G[공개 UUID·카드·상세와 실제 DB 대조]
  G --> H[기록 선택 주소와 새로고침 복원]
  H --> I[통신 단절 안내와 마지막 상세 보존]
  I --> J[연결 복구 후 실제 200과 오류 안내 해제]
  J --> K[쿠키 제거와 실제 401 후 재로그인]
  K --> L[동일 실행·확정 집계 재확인과 검증 DB 정리]
```

수집은 기존 세션 잠금과 저장 트랜잭션을 사용하고, 검수는 기존 원본 → 후보 → 공개본 잠금 및 후보별 독립 트랜잭션을 유지한다. 신규 테스트는 화면 조작과 실제 저장 결과를 관찰하며 업무 처리 경로를 대체하지 않는다.

## 2. SPEC 대비 확인

| SPEC·검증 번호 | 확인 내용 | 실제 검증 위치와 결과 |
|---|---|---|
| 8.1 / T3-14~15 | 상세 복귀·새로고침 조건 복원, 손상 세션과 저장소 오류 | 실제 연결 인수와 기존 `admin-importance.live.mjs`, `admin-reviews.browser.mjs` 통과 |
| 8.1~8.2 / T3-16~17 | 현재 페이지 선택, 모달 확인·사유·초점·중복 방지 | 실제 승인·거절 각각 2건과 기존 선택·모달 브라우저 검증 통과 |
| 8.2 / T3-24~25 | 응답 유실 후 상태 재조회, 100건 프록시, 탭 복귀 상태 유지 | 실제 저장 후 응답 유실, 30초 전후 100건 및 브라우저 검증 통과. DB 무응답의 API 근거는 Step 32 유지 |
| 8.3 / T3-28~30 | 실제 시작·접수·기록 연결, 요청 ID 보존과 재확인 | 실제 외부 연결 인수와 기존 수집 접수 검증 통과. 접수 확정 동시성의 API 근거는 Step 32 유지 |
| 8장·9장 / T3-43~44 | 확인 불가·통신 오류를 유휴·인증 만료로 오인하지 않고 회복 | 실제 오프라인·복구 및 실제 401·재로그인, 429·탭 복귀·자동 갱신 검증 통과 |
| 8장·9장 / T3-45~46 | 안전한 오류 표시, 공개·기존 관리자 탐색 유지 | 원문 비노출·안전한 텍스트, 공개 4건 및 기존 관리자 회귀 통과. CLI·Cron의 기존 API 근거는 Step 31~32 유지 |
| 8.3 / T3-49~51 | 기록 선택·페이지·주소 복원, 실행 중 과거 상세 유지, 빈 기록·오류별 재시도 | 실제 혼합 42건과 수집 조회·접수 전체 브라우저 검증 통과 |

이번 단계는 PLAN이 지정한 웹 인수 범위를 판정한다. T3-01~51 전체의 최종 충족 판정과 실제 복원·대상 적용은 앞당기지 않았다. Step 32 대응표의 웹 인수 후속 상태를 이번 리포트로 연결했다.

## 3. 테스트 결과

실행 명령(프로젝트 루트, 웹 명령은 `apps/web`에서 실행):

```bash
npm run typecheck
npm run build --workspace apps/api
node --check apps/web/test/admin-ingestion.live.mjs
node /tmp/mvp3-step33-admin.cjs
node /tmp/mvp3-step33-admin-remaining.cjs

FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step33-playwright.mjs \
STEP33_ACCEPTANCE=1 node --test --test-reporter=spec \
  --test-name-pattern='Step 33 최종 인수' test/admin-ingestion.live.mjs

FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf \
LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu \
PLAYWRIGHT_MODULE=/tmp/mvp3-step32-playwright.mjs \
node --test --test-isolation=none --test-reporter=spec --test-concurrency=1 \
  --test-name-pattern='^(키보드|페이지 이동 실패|320px|실제 정책으로 기본)' \
  test/policy-accessibility.e2e.mjs test/policy-exploration.e2e.mjs

python3 /tmp/mvp3-step33-summarize.py
git diff --check
```

| 검증 | 종류 | 고유 통과 |
|---|---|---:|
| 기존 관리자 목록·상세·접근성·이력·누락·인증 6개 파일 | 브라우저 | 163 |
| 일괄 확인·결과·재조회 | 브라우저 | 35 |
| 실제 중요도 탐색·복원·일괄 검수·100건 프록시 | 실제 API·DB 연결 | 15 |
| 수집 상태·선택·자동 갱신·접수 재확인 | 실제 API·DB 연결 및 장애 주입 | 47 |
| 공개 키보드·320/640px·조건부터 상세 및 공식 링크 | 브라우저 | 4 |
| 실제 외부 수집부터 검수·공개·통신 복구·재로그인 | 실제 외부·API·DB·브라우저 연결 | 1 |
| 합계 | 중복과 상위 실행기 제외 | 265 |

테스트 이름으로 중복을 제거하고 회귀 실행기 3건을 집계에서 제외했다. 성공한 고유 테스트의 전체 목록은 `.local/mvp3-step33/results.json`에 있다. API 전체 2,986건의 Step 32 결과를 이번 통과 건수에 합치지 않았다.

### 검증 경계와 초기 실패

- **실제 연결 인수:** 외부·API·DB·브라우저 응답 대체 없이 정상 로그인과 시작 버튼을 사용했다. 실제 80페이지 수집, 키보드 모달 조작, 공개 카드·상세와 DB UUID 대조를 수행했다. 네트워크 단절은 브라우저의 오프라인 기능, 인증 종료는 쿠키 제거 후 서버의 실제 401로 재현했다.
- **기존 회귀:** 실제 NestJS·PostgreSQL과 원래 웹 소스의 별도 프로덕션 빌드를 사용한다. 고정 외부 응답, SQL 지연, 브라우저 응답·시계·탭 상태 주입을 사용하는 장애 및 경계 검증은 실제 외부 연결 인수와 구분한다. 공개 4건은 기존 개발 웹·API의 읽기 흐름을 사용하며 오류·크기 경계 일부는 기존 응답 대체를 유지한다.
- 최초 관리자 실행은 임시 브라우저 어댑터 경로 누락으로 준비에 실패했다. 기존 설치 경로를 잇고 다시 실행했으며 제품 의존성은 추가하지 않았다.
- 최초 실제 연결 인수는 수집·검수·공개까지 성공했지만 통신 복구 직후 이전 오류 표시를 너무 일찍 검사해 실패했다. 실제 200 응답과 화면 오류 안내 해제를 기다리도록 수정하고, 새 빈 DB에서 같은 실제 외부 전체 흐름을 재실행해 통과했다. 목록 갱신과 마감 포함 공개 응답도 대응하는 실제 응답과 화면 반영까지 기다린다.
- 관리자 보조 실행은 마지막 접수 묶음 전 종료 코드 143으로 중단됐다. 중단 원인은 확인하지 못했다. 개별 성공이 기록된 검증만 보존하고 미완료 접수 묶음은 새 격리 DB에서 재실행했다. 중단 실행의 두 임시 DB와 세션을 조회·정리했으며 남은 접수 묶음은 종료 코드 0으로 완료했다. 중단 자체를 전체 회귀 성공으로 세지 않았다.

## 4. DB 상태 변화

실제 연결 인수 DB: `mvp3_step30_80398822e27d4703ab437ef994fc23f3`. 정상 로그인과 웹 버튼에서 아래 변화가 발생했고, 재로그인 뒤에도 같은 실행과 확정 결과가 보존됐다.

| 테이블 (한글 설명) | 시작 전 | 실제 수집 후 | 승인·거절 후 |
|---|---:|---:|---:|
| ingestion_runs (실행 기록) | 0 | 1 | 1 |
| source_policies (수집 원본) | 0 | 3,997 | 3,997 |
| policy_reviews (검수 후보·이력) | 0 | 3,997 | 3,997, 선택 4건의 상태 변경 |
| policies (공개 정책) | 0 | 0 | 2 |

실행한 조회(전체 SQL은 `collectionSnapshot`과 연결 인수 테스트에 존재):

```sql
SELECT id, trigger, request_id, status, commit_outcome, result
  FROM ingestion_runs ORDER BY accepted_at LIMIT 5;
SELECT external_id, title FROM source_policies ORDER BY external_id LIMIT 5;
SELECT id, status, rejection_reason, reviewed_by
  FROM policy_reviews WHERE id = ANY($1::uuid[]) ORDER BY id;
SELECT id, external_id, title FROM policies ORDER BY id;
```

실제 실행 행 1건:

| id (실행 ID) | status (종료 상태) | commit_outcome (DB 반영) | result.counts.NEW (신규 원본) |
|---|---|---|---:|
| 6eebd57c-54be-4c98-aae1-241d068d57ec | SUCCESS | COMMITTED | 3,997 |

실제 원본 표본 1건(5건 전체는 `connected.json`):

| external_id (외부 정책 ID) | title (원본 제목) |
|---|---|
| 20240109005400100001 | 신생아 특례 구입·전세대출 |

실제 검수 변경 행 4건. 처리자 `reviewed_by`는 모두 검증용 합성 계정 `ingestion-reviewer`다.

| id (검수 ID) | status (처리 상태) | rejection_reason (거절 사유) |
|---|---|---|
| 012ce6a5-250a-4c3d-9191-a9091d6d41a4 | APPROVED | NULL |
| 01325c6f-4d11-4bc4-b511-94c2ecb3f81d | APPROVED | NULL |
| 01619ad1-a346-406c-9011-c7139f3def0d | REJECTED | Step 33 연결 인수 검증 |
| 01633a6b-c4c8-41df-8428-f7bc8a0ab326 | REJECTED | Step 33 연결 인수 검증 |

실제 공개 행 2건. 승인 대상의 외부 ID 및 공개 검색 응답·카드·상세 UUID와 대조했다.

| id (공개 UUID) | external_id (외부 정책 ID) | title (공개 제목) |
|---|---|---|
| 629f9502-111e-48c0-b531-47648bc60062 | 20261004005400213902 | 청년농부 네트워크 지원 |
| ddde03d4-3d9e-4607-bc52-bd513a418083 | 20260326005400212291 | 2026년 평택시 청년창업자를 위한 크라우드 펀딩사업 지원 |

개발 DB는 검증 전후 각 테이블의 모든 행 해시를 읽기 전용으로 비교했다. `policies`는 공개 정책, `source_policies`는 원본, `policy_reviews`는 검수와 이력, `ingestion_runs`는 수집 실행, `regions`는 지역이다.

```sql
SELECT count(*)::int AS count,
       md5(coalesce(string_agg(md5(row_to_json(t)::text), '' ORDER BY id), '')) AS digest
  FROM policies t;
```

같은 조회를 고정된 5개 테이블에 수행했고 지역 정렬 키는 `code`를 사용했다.

| 테이블 | 변경 전 | 변경 후 | 전체 행 해시 |
|---|---:|---:|---|
| policies | 3,391 | 3,391 | 동일 |
| source_policies | 3,963 | 3,963 | 동일 |
| policy_reviews | 1,056 | 1,056 | 동일 |
| ingestion_runs | 0 | 0 | 동일 |
| regions | 537 | 537 | 동일 |

실제 연결 인수 DB와 회귀 DB는 종료 후 제거하고 이름으로 재조회했다. 중단 실행의 정리는 `interrupted-cleanup.json`, 정상 실행의 정리는 `connected-cleanup.json`과 `admin-remaining-cleanup.json`, 최종 잔여 DB·세션은 `after.json`에 기록했다. 기존 보존 DB와 개발 데이터는 변경하지 않았다.

## 5. 입출력 타입과 실제 예시

기존 계약을 유지했다. `packages/shared/src/admin.ts`의 실제 타입:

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
| requestId | string | 웹 접수 중복 방지용 UUID | 766e991e-9808-47f3-93e6-14a3bf583e25 |
| run.id | string | 수집 실행 ID | 6eebd57c-54be-4c98-aae1-241d068d57ec |
| items[].outcome | 문자열 결과 구분 | 원래 검수 요청의 확정 결과 | SUCCESS |
| summary | 집계 객체 | 전체·성공·충돌·실패·확인 필요 | 2 / 2 / 0 / 0 / 0 |

실제 수집 입력:

```json
{"requestId": "766e991e-9808-47f3-93e6-14a3bf583e25"}
```

실제 일괄 승인 출력 핵심 필드:

```json
{
  "items": [
    {
      "id": "012ce6a5-250a-4c3d-9191-a9091d6d41a4",
      "outcome": "SUCCESS"
    },
    {
      "id": "01325c6f-4d11-4bc4-b511-94c2ecb3f81d",
      "outcome": "SUCCESS"
    }
  ],
  "summary": {
    "total": 2,
    "success": 2,
    "conflict": 0,
    "failed": 0,
    "unknown": 0
  }
}
```

원래 요청의 해시와 전체 응답은 `connected.json`의 `posts`, `approval`, `rejection`에 보존했다. 인증값·비밀번호·키는 기록하지 않았다.

## 6. API 호출 결과

API 변경 없음. 실제 웹 조작은 다음 기존 진입점을 통과했다.

| 진입점 | 실제 결과 | 대조 |
|---|---|---|
| POST /api/v1/admin/ingestion/runs | 202, 위 requestId의 실행 1건 | 접수 뒤 실제 수집 지속 |
| GET /api/v1/admin/reviews | 200, 전체 3,997건 중 2페이지 20건 | 상세 복귀·새로고침 결과 동일 |
| POST /api/v1/admin/reviews/batch-approve | 200, 성공 2건 | DB 승인 2건·공개 2건 |
| POST /api/v1/admin/reviews/batch-reject | 200, 성공 2건 | DB 거절 2건·trim한 공통 사유 |
| POST /api/v1/policies/search | 마감 포함 2건 | 실제 공개 UUID와 카드 일치 |
| GET /api/v1/admin/ingestion/status | 복구 뒤 실제 200 | 오류 안내 해제·마지막 실행 유지 |
| 관리자 조회의 쿠키 제거 | 실제 401 | 보호 화면 제거·로그인 이동 후 복구 |

연결 인수의 쓰기 요청은 수집·승인·거절 각각 1회로 총 3회다. 초기 오류 응답의 본문은 별도 수집하지 않았으며 상태 코드와 보호 화면 전환을 실제 검증했다.

## 7. 화면 확인

제품 화면 변경 없음. 다음은 최종 연결 인수에서 생성한 실제 캡처다. 공개 320/640px는 기존 접근성 검증, 아래 모바일 캡처는 390px다.

| 화면 | 캡처 경로 (`.local/mvp3-step33/` 아래) | 확인 내용 |
|---|---|---|
| 실제 수집 종료 | `step33-collected.png` | 정상 종료·반영 확정과 3,997건 집계 |
| 일괄 승인·거절 결과 | `step33-approve.png`, `step33-reject.png` | 두 후보씩 성공한 상세 내역 |
| 공개 모바일 목록·상세 | `step33-public-mobile.png`, `step33-public-detail-mobile.png` | 승인한 공개 정책과 UUID, 가로 넘침 없음 |
| 통신 단절 | `step33-offline.png` | 영역별 오류와 마지막 정상 상세 보존 |
| 복구 후 모바일 | `step33-recovered-mobile.png` | 오류 해제·동일 실행·확정 집계·선택 행 유지 |

공개 모바일, 통신 단절, 복구 후 캡처를 직접 열어 텍스트·집계·긴 ID와 배치도 확인했다. 제품 화면 변경이 없어 개발 웹을 재생성하지 않았고 `http://localhost:3000`과 `/admin/ingestion`을 기존 정상 컨테이너에서 유지했다.

## 8. 남은 문제와 미검증 범위

- Step 33 범위의 미해결 실패 없음. 초기 검증 오류는 수정·재실행했고 중단된 묶음의 필수 미완료 검증도 완료했다.
- Step 34의 실제 백업 복원·전환 재현과 Step 35의 대상 적용·첫 수집 및 T3-01~51 전체 최종 판정은 미실행이다.
- 이번 실제 수집은 격리 DB의 웹 경로 1회 완주를 최종 근거로 삼는다. 최초 시도도 수집은 완주했으나 연결 인수 전체는 실패했으므로 성공 건수에 포함하지 않았다. CLI·Cron 실시간 재수집은 이번 범위에 포함하지 않았다.
- SPEC·SPEC_SUMMARY, 기능·API·DB·모듈·패키지·환경 파일 변경 없음. 커밋은 실행하지 않았다.
- 전체 원시 근거: `.local/mvp3-step33/`의 `results.json`, `connected.json`, `connected-import.jsonl`, `admin-partial.log`, `admin-remaining.log`, `public.log`, `connected.log`, 초기 실패 로그와 정리 JSON. 임시 실행기도 함께 보관했다.

## 9. 추천 커밋

- `test(mvp3-step33): 실제 웹 연결 인수와 공개 및 오류 복구 검증`
