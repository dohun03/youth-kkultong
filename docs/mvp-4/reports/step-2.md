# MVP 4 Step 2 검증 리포트

- 작성 시각 2026-12-09 18:18 KST (한국 표준시)
- Step 목표는 온통청년을 공통 접수부터 검증·변환·저장·종료까지 연결하는 것이다.
- 실행 환경은 로컬 NestJS API, Next.js, Node.js 24, PostgreSQL 17.11이다. 운영 규모 자료는 Step 1에서 만든 격리 DB의 별도 복제본인 `mvp4_step2`를 썼다.

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 온통청년 공통 경로 3개, 저장·누락·집계 호환 확인 |
| 테스트 | API 101개 파일 3,018건 파일별 최종 통과. 실제 접수 경로 6건, 브라우저 5건 통과 |
| DB 상태 변화 | 실수집 4,000건. 신규 2, 변경 556, 동일 3,442, 누락 65. 공개 3,391행의 체크섬 동일 |
| API 호출 | 웹 신규 202, 동일 출처·요청 재접수 200, 같은 실행 UUID 반환 |
| 화면 | 새 컨테이너 HTTP 200, 관리자 브라우저 5건 통과 |
| 검증 범위 | 실제 온통청년 호출은 CLI에서 실행. 웹·예약은 제어한 외부 응답으로 실제 접수·DB·종료 흐름 확인 |

## 1. 동작 흐름

```mermaid
flowchart TD
  A["웹 · 명령줄 · 04:00 예약"] --> B{"출처별 접수와 요청 ID 확인"}
  B -- 기존 요청 --> C["기존 실행 응답"]
  B -- 신규 --> D["전용 DB 연결 잠금과 접수 행 저장"]
  D --> E["온통청년 전체 페이지 수집 · 검증 · 변환"]
  E --> F["저장 트랜잭션에서 원본·누락·검수 후보 반영"]
  F --> G["같은 트랜잭션에 실행 집계 기록 후 커밋"]
  E -- 검증 실패 --> I["실패 기록과 잠금 해제"]
  F -- 저장 실패 --> H["롤백"]
  H --> I
  G --> J["확정 결과 확인 · 잠금 해제 · 종료 기록"]
```

출처 잠금은 접수부터 종료 정리까지 전용 연결에 유지된다. 저장 트랜잭션은 전체 외부 응답 검증이 끝난 뒤 시작한다. 종료 처리에서 별도 연결이 실행 행의 확정 결과를 읽는다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 2.1, 3.2 | 최신 원본의 탐지 제목·분야와 검수 스냅샷의 분야를 저장. 수집 변환에서 지원 대상과 조건 상태 계산 | Migration(스키마 변경 기록) 적용과 NULL 거부 확인, 공통 변환 및 실제 HTTP 수집 | 통과 |
| 4.1~4.2, T4-06 | 직전 해시와 공개본·후보를 구분해 판정. 누락 누적·복귀, 조회수만 달라진 재수집에서 공개본 보존 | 웹 수집 → 관리자 승인 → 0건 2회 → 조회수 바뀐 정책 복귀, 실제 SQL 재조회 | 통과 |
| 7.4, 8.1 | 웹·CLI(명령줄)·예약의 공통 접수와 중복 실행 방지 | HTTP 상태 202·200·409, Next.js 프록시와 독립 프로세스 및 등록된 예약 작업을 사용한 6가지 접수 순서. 04:00 KST 등록을 확인한 뒤 테스트에서 등록된 타이머의 발화 시각만 앞당겨 실행 | 통과 |
| 8.2, T4-16 | 정책과 실행 증거 원자성, 실패 시 롤백 | 커밋 전 기록 실패, 실제 DB 제약 오류, 웹과 외부 CLI의 잠금·종료 대조 | 통과 |
| 8.2, T4-18 | 과거 JSONB 보존, API 공통 집계, 인증·요청 검증 | 과거 결과 체크섬과 HTTP 상세·상태·목록, 신규 JSONB·파일 로그 대조 | 통과 |

지원 대상과 조건 상태는 수집 변환 결과에 포함된다. 공개본에 저장하는 시점은 계획의 승인 쓰기 단계인 Step 13이다. 이 단계는 원본과 검수 후보에 해당 스냅샷의 분야를 저장하며, 기존 원본 조회수 컬럼은 승인 화면과 기존 승인 경로에서 Step 20까지 사용한다.

## 3. 테스트 결과

```bash
npm run typecheck
npm run build --workspace apps/api
npm run migration:run
npm run migration:show
npm run import:policies
npm test
node --test --test-concurrency=1 --test-name-pattern='선점과 중복 로그' apps/api/test/live/ingestion-paths.live.mjs
docker build --target api -t youth-kkultong-mvp4-step2-api .
docker build --target web -t youth-kkultong-mvp4-step2-web .
git diff --check
```

Migration과 실수집은 `mvp4_step2`에서 실행했다. 첫 회귀 시도에서 같은 DB를 사용하는 CLI가 실수집과 잠금을 공유했다. 회귀 전용 DB `mvp4_step2_tests`를 만들어 전체 회귀를 다시 돌렸다. Next.js 프록시 통합 테스트는 독립 데이터베이스를 만들고 종료 시 정리했다.

| 테스트 | 한글 설명 | 종류 | 결과 |
|---|---|---|---|
| `admin-ingestion-start.integration.spec.ts`, `ingestion-run-repository.integration.spec.ts`, `policy-collection-write.integration.spec.ts` | HTTP 접수, 집계 호환, 누락·복귀, 원자적 저장 | 통합 | 핵심 52건 통과 |
| `ingestion-paths.live.mjs` | 웹·CLI·예약이 각각 선점하고 나머지 두 경로와 경쟁. 성공 집계와 로그의 실행 UUID 대조 | 통합 | 6건 통과 |
| 실제 `npm run import:policies` | 실제 온통청년 80페이지, 실행 결과·파일 로그·DB 재조회 | 운영 규모 복제본 | 종료 코드 0, 성공·반영 확정 |
| 관리자 수집 화면 `admin-ingestion.live.mjs` | 실제 로그인, 여섯 집계, 모바일, 실행 종료 자동 갱신 | 브라우저 | 5건 통과 |
| API 전체 회귀와 변경 테스트 재확인 | 전체 실행에서 통과한 93개 파일과 후속 재검증의 파일별 최종 결과 | 단위·통합 | 101개 파일 3,018건 통과 |

회귀 전용 DB 전체 실행에서 32건이 실패했다. 신규 제약에 맞춘 시험 입력과 조회수 제거 후의 보존 기대값을 보완했다. 잠금 폐기 검증은 실제 서버 세션이 사라진 것을 조회한 뒤 재접수를 검사하도록 보완했다. 8개 파일 재검증에서 237건이 통과했다. 이 재검증에는 앞서 통과한 공통 변환 테스트 파일도 포함된다.

관리자 검수 목록 성능 검증은 전체 실행에서 중요도순 p95(요청 95백분위 응답 시간) 3,266ms로 실패했다. 같은 5,000건과 2초 기준으로 단독 재실행한 결과 중요도순 976ms, 오래된순 947ms, 최신순 1,005ms였다. 실행 로그는 `api-regression-isolated.log`, `api-regression-recheck.log`, `performance-recheck.log`에 있다.

## 4. DB 상태 변화

실수집 전후 실행한 조회 중 일부다.

```sql
SELECT count(*), md5(string_agg(md5(to_jsonb(p)::text), '' ORDER BY id)) FROM policies p;
SELECT count(*), count(*) FILTER (WHERE normalized_title IS NULL) FROM source_policies;
SELECT count(*) FROM policy_reviews;
SELECT id, source, trigger, status, commit_outcome, result
FROM ingestion_runs ORDER BY accepted_at DESC, id ASC LIMIT 1;
```

| 테이블 | 전 | 후 | 확인 |
|---|---:|---:|---|
| 공개 `policies` | 3,391 | 3,391 | 전체 행 체크섬 `f3d2bc1fd9932563a1875f2d452a24c0` 동일 |
| 원본 `source_policies` | 4,063 | 4,065 | 탐지 제목 NULL 0행. NULL 쓰기는 SQLSTATE `23502`로 거부 |
| 검수 `policy_reviews` | 1,716 | 2,100 | 생성 384건, 기존 대기 대체 384건 |
| 실행 `ingestion_runs` | 2 | 3 | 과거 결과 2건의 JSONB 체크섬 동일 |

실제 온통청년 실행 `e7122272-5206-4846-bdb8-daee9faafe1c`는 `CLI / SUCCESS / COMMITTED`다. 80페이지를 각각 한 번 요청했고 마지막 로그의 `saveAttempts`(저장 시도)와 실행 집계가 SQL 조회와 일치했다. 종료 후 해당 DB의 advisory lock(응용 잠금)은 0건이었다.

HTTP 회귀에서는 공개 UUID `88d90853-5d08-4ec5-b828-bc257e173f51`와 승인 검수 UUID `5e55b145-60d3-4d23-b02e-4903dd5ae6a1`를 사용했다. 공개 행 전체와 승인 이력이 유지됐다.

| 실행 UUID | 마지막 판정 `last_collection_result` | 누락 `missing_count` | 최신 원문 `inqCnt` |
|---|---|---:|---:|
| `89318446-24dc-48c6-a107-010bd1af081d` | NEW | 0 | 7 |
| `45ebd0cd-1a44-4d99-9357-19674ce983bd` | MISSING | 1 | 7 |
| `f3433e09-9d87-44c6-a079-ccc56d1dd893` | MISSING | 2 | 7 |
| `f60c21df-8274-4939-9bc4-621e27432d08` | UNCHANGED | 0 | 99 |

원본 UUID와 해시는 네 실행에서 동일했다. 탐지 제목 `청년a2`와 분야 `[HOUSING, EDUCATION]`은 신규 저장 때 원본과 검수에서 대조했다.

## 5. 입출력 타입과 실제 예시

```ts
export interface IngestionRunRequest { source?: 'youthcenter'; requestId: string }

export interface IngestionRunResult {
  counts: { NEW: number; CHANGED: number; UNCHANGED: number; MISSING: number };
  reviewCreatedCount: number;
  reviewSupersededCount: number;
}
```

| 필드 | 타입 | 한글 설명 | 실제 값 예시 |
|---|---|---|---|
| `source` | `'youthcenter'` 선택 | 수집 출처, 생략 시 온통청년 | `youthcenter` |
| `requestId` | UUID 문자열 | 재접수 식별자 | `9d34cbc1-e1cf-4c31-8aef-27f261ec9c56` |
| `counts` | 음이 아닌 정수 4개 | 신규·변경·동일·누락 | 2·556·3,442·65 |
| `reviewCreatedCount`, `reviewSupersededCount` | 음이 아닌 정수 | 검수 생성·대체 | 384·384 |

실수집에서 DB와 CLI의 확정 집계는 다음과 같다.

```json
{"counts":{"NEW":2,"CHANGED":556,"MISSING":65,"UNCHANGED":3442},"reviewCreatedCount":384,"reviewSupersededCount":384}
```

## 6. API 호출 결과

인증과 Origin(웹 요청 출처)을 통과한 실제 HTTP 요청의 본문이다.

```text
POST /api/v1/admin/ingestion/runs
{"requestId":"9d34cbc1-e1cf-4c31-8aef-27f261ec9c56"}
```

HTTP 202의 핵심 필드다.

```json
{"run":{"id":"c51e0e02-ae59-4c6e-a37c-4ad965facf5b","source":"youthcenter","status":"ACCEPTED","commitOutcome":"NOT_COMMITTED","result":null}}
```

| 항목 | 한글 설명 | SPEC 기준 | 실제 결과 | 일치 |
|---|---|---|---|---|
| 신규 요청 | 접수 결과 | 202·실행 ID | 202·`c51e0e02-ae59-4c6e-a37c-4ad965facf5b` | O |
| 기존 요청 | 같은 출처·요청 재접수 | 200·같은 ID | `source=youthcenter` 명시 요청도 200·같은 ID | O |
| 상태 | 원래 접수의 확인 | `requestedRun` | 해당 실행과 `source=youthcenter` 반환 | O |
| 과거 상세 | 공통 집계 | 기존 JSONB 유지, 응답에서 공통 필드 반환 | DB의 구형 조회수 집계 7 보존, 상세 응답은 공통 필드만 반환 | O |

같은 출처에 다른 요청이 들어왔을 때 실제 HTTP 409 응답의 핵심 필드다.

```json
{"code":"INGESTION_ALREADY_RUNNING","currentRunId":"c51e0e02-ae59-4c6e-a37c-4ad965facf5b"}
```

## 7. 화면 확인

새 웹·API 이미지를 빌드해 `http://localhost:3000`에 Step 2 검증용 컨테이너를 띄웠다. `/policies`, `/admin/ingestion`과 `/api/v1/health` 프록시 응답은 모두 HTTP 200이다.

| 확인 화면 | 캡처 경로 | 확인 내용 |
|---|---|---|
| 관리자 수집 상세 | `.local/mvp4-step2/ingestion-desktop.png` | 수집 판정 4개와 검수 생성·대체 집계, 마지막 정상 시각 |
| 모바일 수집 상세 390px | `.local/mvp4-step2/ingestion-mobile.png` | 여섯 집계와 실행 UUID를 가로 넘침 없이 표시 |

## 8. 남은 문제와 미검증 범위

- CLI에서 실제 계정으로 전체 수집했다. 웹과 예약은 외부 응답을 제어한 별도 DB에서 확인했다.
- 실제 운영 데이터베이스 전환, 정부24, 중복 탐지와 DB 예약 설정은 PLAN의 후속 Step에 속한다.
- 검증 원본은 `.local/mvp4-step2/`의 실행·웹 요청·프록시·이관 로그에 있다.

## 9. 추천 커밋

- `feat(mvp4-step2): 온통청년 공통 수집 접수와 저장 연결`
