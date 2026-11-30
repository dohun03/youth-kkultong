# 청년꿀통(youth-kkultong) — MVP3 작업 결과

수정일: 2026-12-01, 상태: Step 1~35 및 MVP3 전체 인수 완료, 별도 관리자 UX 개선

## 1. Step 1 범위와 시작 상태

`AGENT_RULES.md` → PLAN Step 1 → SPEC 1장과 9장 및 관련 계약 → MVP2 완료 기록 → 실제 소스를 확인했다. 제품과 모듈 경계는 PRD와 ARCHITECTURE에 대조했다.

| 확인 대상 | 결과 |
| --- | --- |
| 기준 문서 | PRD v0.14, ARCHITECTURE v0.9, MVP3 SPEC v0.3, PLAN v0.2 |
| 선행 완료 | MVP2 PLAN Step 1~41과 전체 완료 기준이 모두 체크됨. SUMMARY 46~53절에서 최종 회귀, 실제 수집, 자동 수집 활성화와 별도 Cron 재현의 범위를 구분 |
| Git 시작 상태 | `8951a2c`, 변경 파일 없음 |
| 현재 구현 | MVP2의 검수, 수집, 인증과 웹이 존재. 중요도, 일괄 검수, `ingestion_runs`와 수집 운영 화면은 미구현 |
| 현재 실행 환경 | Node.js v24.18.0, npm 11.16.0, Docker 29.7.2. 기존 프로젝트의 웹, API와 PostgreSQL 컨테이너는 정지 상태 |
| 설계 대조 | 승인된 기능, API, DB 또는 모듈 책임을 바꿔야 하는 충돌은 발견하지 못함. 아래 차이는 PLAN에 이미 포함된 확장 작업 |

Step 1은 시작 상태의 대조와 검증이다. 제품 소스, 의존성, API, DB 스키마와 환경설정은 변경하지 않았다. 기존 컨테이너와 볼륨은 정지 상태를 유지하고 별도 테스트 환경을 사용했다. `SPEC_SUMMARY.md`는 없어 생성하지 않았다.

## 2. 실제 코드에서 재사용할 위치

별도 표기가 없는 API 경로는 `apps/api/src/` 기준이다.

| 역할 | 현재 위치와 유지 기준 |
| --- | --- |
| 원본 필드 비교 | `modules/policies/rules/reviews/policy-field-diff.ts`의 `calculatePolicyFieldDiff`. 최상위 `inqCnt` 제외, 필드 유무와 NULL 구분, 공백과 배열 순서 보존, 중첩 객체 키 정렬을 재사용 |
| 목록과 상세 | `modules/policies/repositories/policy-review.repository.ts`, `services/reviews/policy-reviews-read.service.ts`. 보관 당시 제목, 기준본과 변경본, 상세의 읽기 전용 REPEATABLE READ, `canReview` 조립을 유지 |
| 후보 생성과 검수 조건 | 같은 모듈의 `rules/reviews/policy-review-decision.ts`, `policy-review-eligibility.ts`. 공개본 일치와 거절 해시의 재검수 방지, 최신 원본 및 두 해시와 공개 UUID 검사를 유지 |
| 개별 승인과 거절 | `services/reviews/policy-review-approval.service.ts`, `policy-review-rejection.service.ts`와 Repository의 `findReviewForUpdate`. 원본 → 후보 → 공개본 잠금, 독립 트랜잭션, `40P01` 또는 `40001`만 한 번 재시도하는 진입점을 재사용 |
| 승인 공개와 조회수 | 승인 서비스와 `repositories/policy.repository.ts`. 승인 스냅샷의 구조, 해시와 출처 식별자 재검증, 기존 공개 UUID와 원본의 최신 조회수 보존 |
| 전체 수집 저장 | `services/collection/policy-collection-write.service.ts`의 `saveCollection`. 같은 QueryRunner에서 원본, 누락, 후보와 공개 조회수를 한 트랜잭션으로 반영. COMMIT 결과 불명은 `PolicyCollectionCommitError`로 전달 |
| 공통 수집과 상세 로그 | `modules/ingestion/services/ingestion.service.ts`, `ingestion-log.service.ts`와 `youth-center/`. 전체 페이지 검증, 변환, 내용 해시와 기존 JSONL의 실행 ID, 단계, 확정 건수 및 안전한 실패 코드 변환을 유지 |
| 중복 실행과 CLI/Cron | `services/ingestion-lock.service.ts`의 고정 키 `202610180001`, `services/policy-schedule.service.ts`, `ingestion-schedule.module.ts`, `cli/import-policies.ts`. 세션 잠금과 정리, 매일 04:00 한국 시간, HTTP 전용 스케줄 등록, CLI 종료 코드 0/1/2를 유지 |
| 인증과 요청 보호 | `modules/admin/guards/admin.guard.ts`, `services/admin-cookie.service.ts`, `admin.module.ts`, `main.ts`, `common/request-protection.ts`, `api-exception.filter.ts`. 서명과 만료 검사, HttpOnly 쿠키, POST Origin, 엄격한 JSON, 호출 제한과 안전한 오류 응답을 재사용 |
| 공용 계약 | `packages/shared/src/admin.ts`, `admin.schema.ts`, `index.ts`. UUID, 두 해시와 명시적 NULL, 사유 trim 후 1~1000자, 엄격한 query 검증을 재사용 |
| 관리자 웹 | `apps/web/app/admin/admin-session.tsx`, `reviews/page.tsx`, `reviews/[id]/`, `history/`, `missing/`. 기존 개별 검수, 응답 유실 후 GET 재조회, 안전한 텍스트와 HTTP(S) 링크 표시를 유지. `apps/web/next.config.ts`의 같은 출처 프록시를 재사용 |
| 공개 조회와 운영 | 공개 조회는 `policies`만 사용. `database/data-source.ts`의 자동 스키마 동기화 금지, Migration 3개, 기존 DB와 로그 볼륨 및 MVP2 OPERATIONS의 백업과 복원 절차를 유지 |

새 파일은 ARCHITECTURE 6장의 소유 모듈과 역할별 폴더에 배치한다. Policies는 검수와 정책 저장, Ingestion은 실행 기록의 조회와 상태 정리, Admin은 HTTP 인증과 진입을 맡는다. 실행 증거는 같은 EntityManager를 받는 콜백으로 연결하고 Policies에서 Ingestion을 역참조하지 않는다.

## 3. 현재 동작과 후속 Step의 경계

| 현재 코드 | SPEC에 따른 확장 기준 | 담당 Step |
| --- | --- | --- |
| 필드 차이만 계산하고 분류 타입과 함수 없음 | 60개 필드와 최고 등급, 미분류 HIGH, NEW의 NULL, 손상된 기준본 경고를 순수 함수로 계산 | 2 |
| 목록은 COUNT와 페이지 SELECT, 최신 생성순. query limit은 1~50 허용 | 대기는 두 스냅샷 일괄 조회 후 중요도 필터, 세 정렬, total과 페이지 산출. 대기만 20/50/100, 기본 IMPORTANCE. 이력과 누락의 기존 계약 보존 | 3~4 |
| 웹은 제목, 유형과 10/20/50건, 메모리 상태 | 중요도, 정렬, 대기 기간, 초과 페이지 복구, 세션 탐색 조건 복원과 현재 페이지 선택 | 5~7, 13 |
| 인증 재확인 시 `checking`으로 바꾸고 보호 화면을 해제 | 최초 인증 보호는 유지하고 로그인 후 재확인은 화면과 메모리를 보존. 통신 오류와 실제 만료 구분 | 6 |
| 개별 승인과 거절만 제공, 모든 JSON 본문 한도 16KiB | 기존 서비스를 후보별 호출. 1~100건 입력, 부분 성공, 결과 불명과 현재 상태 재조회. 세 batch POST만 64KiB, 요청 대기와 업무 수명 분리 | 8~16 |
| 수집 실행 ID와 결과는 파일 로그에만 존재 | Ingestion 소유 실행 테이블 한 개와 안전한 공용 계약 추가. 기존 JSONL은 보존하며 과거 로그를 실행 행으로 이관하지 않음 | 17~19 |
| 저장 전 실행 증거 콜백, 잠금 소유 정보, 종료 연결점과 실행 기록 정리 없음 | 같은 저장 트랜잭션에 확정 증거, PID와 세션 시작 시각, 단계별 대기 상한과 연결 폐기, 실제 잠금에 근거한 중단 및 반영 상태 판정 | 20~24 |
| Admin HTTP 설정은 Policies만 가져오며 수집 조회 API 없음 | HTTP 전용 설정에서 Ingestion을 가져와 현재 상태, 기록 목록과 상세 조회 제공. 웹에 선택 기록과 인증 재확인 중 상태 유지 연결 | 25~28 |
| 수집 시작은 CLI/Cron만 가능 | 웹 requestId를 보관하고 접수 확정 후 202 반환. 같은 실행 ID, 응답 유실 재확인, 단일 잠금과 프로세스 내 실행 | 29~31 |
| MVP2의 백업과 운영 기록 보유 | MVP3 전체 회귀, 실제 웹 인수, 실행 테이블 포함 별도 복원, API와 CLI 동시 전환 후 최종 판정 | 32~35 |

기존 구현을 설명하는 기준은 MVP2 SPEC, 위 확장의 기능별 적용 기준은 MVP3 SPEC이다. 향후 요구사항을 현재 코드의 결함으로 간주하거나 Step 1에서 선행 구현하지 않았다.

## 4. 테스트 DB와 외부 응답 자료

- 운영 DB와 분리한 PostgreSQL `17.11-bookworm` 임시 컨테이너 `youth-mvp3-step1-db`를 생성하고 임의의 로컬 포트를 할당했다. 기존 테스트가 각자 만든 스키마, 별도 연결과 독립 CLI를 사용하며 실제 Migration을 적용한다. 테스트 키와 관리자 계정은 합성값이다.
- `apps/api/test/fixtures/youth-center-list.json`은 총 3,255건 중 첫 5건의 봉투와 최소 3개 필드를 담은 자료다. `youth-center-policy.json`은 21개 필드의 단일 정책이다. 이 두 자료만으로 전체 60개 필드를 검증했다고 간주하지 않는다.
- `docs/api-research/RESULT.md` 2장과 MVP3 SPEC 2.2절의 키는 각각 60개이고 누락, 중복과 추가 키가 모두 0개다. 실제 MVP2 수집 보관본 3,860건의 필드 합집합도 60개이고 분류표 밖 키는 0개다. 이는 자료 준비 확인이며 아직 없는 중요도 구현의 T3-01 통과 근거는 아니다.
- 원래 실제 호출 보관본 `backups/mvp2-step40-1793863062614-437079bf/`의 원문 SHA-256은 `7530e71e87c0d641fd70083aeec68fcd891e8f9b0a29a7097129c5e7115bfcfd`다. 이 보관본의 전체 결과는 후속 검수 실패로 **FAIL을 유지**한다. 같은 원문을 재입력한 최종 검수 보관본 `backups/mvp2-step40-1793863959754-2172ecfe/`의 **PASS와 구분**했다. 각 보관본의 SHA256SUMS 7개 파일, 합계 14개를 현재 다시 대조해 모두 일치했다.
- `ingestion-cli.preload.cjs`, `policy-schedule.integration.spec.ts`와 수집 통합 테스트의 고정 응답 및 모의 HTTP를 재사용할 수 있다. 이번 검증은 실제 온통청년을 새로 호출하지 않았다. 조사 자료와 `backups/`는 Git 제외 로컬 자료이므로 다른 환경에서는 별도 준비가 필요하다.

자료 대조의 기계 판독 결과는 `/tmp/mvp3-step1-materials.json`에 보관했다. 실제 외부 호출과 저장 원문의 재입력, 새 고정 자료 테스트의 결과는 계속 구분한다.

## 5. 이번 Step의 실제 검증

| 검증 | 결과와 범위 |
| --- | --- |
| 전체 타입 검사 | `npm run typecheck` 통과. shared, API 테스트와 웹 포함 |
| API 빌드 | `npm run build --workspace apps/api` 통과. shared 선행 빌드 포함 |
| 전체 API와 DB 회귀 | `npm test` 통과. **79개 스위트, 2,369개 테스트**, 실패와 건너뜀 0건, 약 182초. 실제 PostgreSQL, 검수 경쟁과 재시도, 공개 격리, 인증과 요청 보호, 실제 Next.js 프록시, 독립 CLI와 Cron 검증 포함 |
| 실제 관리자 웹 핵심 흐름 | `admin-flow.live.mjs`의 **5개 통과**. 격리 DB, 실제 NestJS와 별도 프로덕션 Next.js 프록시에서 승인과 거절, 공개 UUID와 최신 조회수, 재수집 충돌, 만료와 모바일 오류 복구 확인 |
| COMMIT 응답 유실 웹 복구 | `admin-recovery.live.mjs`의 **2개 통과**. 별도 Next.js 웹과 실제 격리 API에서 승인 또는 거절 COMMIT 뒤 응답을 끊어도 POST는 한 번만 보내고 GET으로 확정 상태와 이력을 확인. 핵심 흐름과 합계 **7개 고유 시나리오 확인** |
| 자료 무결성 | 위 60개 필드 대조와 보관본 14개 파일 SHA-256 일치 |
| 자원 정리와 문서 검사 | 잔여 테스트 스키마, Advisory Lock과 별도 DB 각각 0개. 테스트 컨테이너와 전용 볼륨 제거, 임시 프록시 프로젝트 정리, 기존 컨테이너 정지 상태 유지. `git diff --check` 통과 |

실행 명령은 아래와 같다. DATABASE_URL은 임시 컨테이너에만 연결하고, 브라우저 라이브러리는 기존 로컬 Playwright 1.64.0을 지정했다.

```bash
npm run typecheck
npm run build --workspace apps/api
# 격리 DB URL, 합성 API 키와 POLICY_SCHEDULE_ENABLED=false를 환경변수로 전달
npm test
cd apps/web
node --test --test-concurrency=1 test/admin-flow.live.mjs test/admin-recovery.live.mjs
# 별도 임시 Next.js 서버가 READY를 알린 뒤 recovery만 다시 실행
node /tmp/mvp3-step1-recovery.cjs
```

브라우저 최초 시도는 시스템 `libnspr4.so`, `libnss3.so`와 `libasound.so.2` 누락으로 시작에 실패했다. 세 라이브러리의 배포 패키지를 `/tmp/mvp3-step1-browser/`에 다운로드하고 추출해 `LD_LIBRARY_PATH`로 연결했다. 시스템 설치나 프로젝트 의존성 추가는 없다. 이후 핵심 흐름 5개는 통과했으나 별도 웹을 요구하는 recovery 2개는 기존 `localhost:3000`이 정지된 상태여서 연결 실패했다. 기존 프록시 fixture로 임시 포트에 웹을 준비한 최종 재검증에서 해당 2개도 통과했다. 최초 환경 실패와 보완 후 결과를 구분하며 제품 코드 수정은 없었다.

출력은 `/tmp/mvp3-step1-` 접두사의 `typecheck.log`, `api-build.log`, `jest.log`, `web-live.log`, `web-recovery.log`에 보관했다. 자료 대조는 `materials.json`, 테스트 DB 정리는 `test-cleanup.json`이다. `/tmp` 결과는 임시 검증 자료이고 저장소의 지속 기록은 이 문서다.

전체 API 실행의 결과 파일 옵션은 루트 npm 명령에서 Jest까지 전달되지 않아 npm 경고가 발생했다. 실제 전체 테스트와 종료 코드 0은 `jest.log`의 최종 집계로 확인했으며 별도 Jest 결과 JSON이 생성됐다고 보고하지 않는다. Node VM Modules와 기존 TypeORM 내부 pg 동시 query 경고도 있었고 테스트 실패는 없었다.

## 6. 남은 문제와 다음 작업

- MVP3 기능과 T3-01~51의 인수는 미실행이다. 이번 회귀 통과는 기존 MVP2의 시작 기준이며 MVP3 기능 완료를 의미하지 않는다. 5,000건 목록의 조회 비용과 p95 측정은 Step 7에서 수행한다.
- 기존 공개 브라우저 65개와 관리자 전체 화면 124개의 재실행은 이번 범위에 포함하지 않았다. MVP2 SUMMARY 47절의 과거 통과 근거와 이번 실제 흐름 7개를 구분하며, 전체 웹 회귀와 MVP3 최종 인수는 Step 32~33에서 진행한다.
- 기존 웹, API와 DB는 정지 상태이므로 현재 사이트와 운영 Cron 성공을 확인한 것으로 보고하지 않는다. MVP2 SUMMARY 53절의 별도 Cron 재현 성공과 실제 운영 예약 실행의 미확인 상태를 유지한다.
- 기존 운영 설정과 매일 04:00 한국 시간 정책을 유지한다. MVP3 전환에서는 SPEC 9장에 따라 쓰기를 중단하고 백업한 뒤 Migration, API와 CLI를 함께 전환해야 한다.
- API 정확한 호출 한도와 `e003` 의미, 삭제 규약, 지역과 실제 거주 자격의 대응 등 이전 미확인 사항은 기존 보수적 판정과 실패 시 데이터 보존 기준을 따른다.
- 다음 요청 대상은 **Step 2: 변경 중요도 계산 함수**다. 이번 작업은 Step 1에서 중단한다.

핵심 코드 읽는 순서: `policy-field-diff.ts` → `policy-review.repository.ts`와 `policy-reviews-read.service.ts` → 개별 승인과 거절 서비스 → `policy-collection-write.service.ts` → `ingestion.service.ts`와 잠금 서비스 → `admin-session.tsx`.

추천 커밋: `docs: MVP3 Step 1 기존 구현 대조와 시작 검증 기록`.

## 7. Step 2 변경 중요도 계산 함수 (2026-11-08)

사용자 요청으로 Step 1의 문서 두 파일을 `42d58c5`(`docs: MVP3 Step 1 기존 구현 대조와 시작 검증 기록`)로 커밋한 뒤 Step 2를 진행했다. AGENT_RULES, PLAN Step 2, SPEC 2장과 7.2절, Step 1 기록 및 기존 비교 함수와 테스트를 대조했다. 설계를 바꿔야 하는 충돌은 없었다.

### 구현과 파일 배치

- `packages/shared/src/admin.ts`에 `ReviewImportance`와 `ReviewClassification`을 추가하고 `index.ts`에서 타입을 내보냈다. 기존 목록과 상세 응답 타입의 연결은 Step 4에서 수행한다.
- `apps/api/src/modules/policies/rules/reviews/policy-review-importance.ts`에 `POLICY_REVIEW_FIELD_IMPORTANCE`와 `calculatePolicyReviewImportance`를 추가했다. Policies 소유의 검수 순수 판정이므로 기존 `policy-field-diff.ts`와 같은 폴더에 배치했다.
- 매핑은 SPEC 2.2절의 60개 필드를 각각 정의하고, 비교 제외 필드 `inqCnt`는 NULL로 표시했다. `Object.freeze`로 매핑 변경을 막고 `Object.hasOwn`으로 프로토타입 키를 일반 미분류 필드로 취급한다.
- 함수는 후보 유형, 기준본과 변경본을 받아 `ReviewClassification`을 반환한다. NEW는 분류와 경고 없이 반환하고, CHANGED는 두 값이 JSON 객체인지 확인한 뒤 기존 `calculatePolicyFieldDiff`를 호출한다. 차이가 없거나 객체가 아니면 HIGH와 `INVALID_REVIEW_SNAPSHOT` 경고를 반환한다.
- 변경 필드의 최고 등급을 선택하며, 미분류는 HIGH와 문자열 오름차순 키 목록으로 반환한다. 이미 HIGH인 필드가 있어도 나머지 미분류 키를 끝까지 수집한다. 원문과 입력 순서, 기존 내용 해시, 후보 생성 및 승인 판단은 보존한다.

### 테스트와 실제 검증

새 `apps/api/test/policy-review-importance.spec.ts`의 **104개 테스트**가 통과했다. 저장소에 있는 SPEC 표를 읽어 전체 매핑과 등급 및 제외 기준을 대조하므로 Git 제외 조사 자료 없이도 반복 실행할 수 있다. 실제 조사 및 수집 보관본과 SPEC의 60개 키 대조 근거는 Step 1의 4절을 따른다.

| SPEC 검증 | 이번 단위 검증의 범위 |
| --- | --- |
| T3-01 | SPEC의 60개 키 중복과 누락, 매핑 등급 및 조회수 제외 일치 |
| T3-02 | 전체 필드의 단독 변경, 여러 등급과 필드 순서가 섞인 변경, 지원 내용의 오탈자, NEW의 분류 없음 |
| T3-03 | 미분류의 추가, 삭제와 값 변경, 정렬 및 특수 키, 동일한 미분류 값 제외 |
| T3-04 | NULL과 필드 누락, 공백, 자료형, 배열 순서와 중첩 값, 객체 키 순서, 동결된 입력 보존 |
| T3-05 | 조회수만 바뀌면 내용 해시 동일, 수정 시각은 해시 변경과 LOW. 기존 후보 생성 규칙과 해시 테스트도 함께 통과 |
| T3-06 | CHANGED의 손상 또는 누락 스냅샷과 차이 없음에 HIGH와 경고. 기존 검수 조건 테스트 통과 |

위 표는 순수 계산과 관련 기존 규칙의 검증 범위다. API, 상세 안내와 승인 저장을 연결한 T3 시나리오의 최종 인수를 뜻하지 않는다. 기존 승인 저장 코드와 스냅샷 검증은 수정하지 않았다.

실행 명령:

```bash
npm run test --workspace apps/api -- --runTestsByPath \
  test/policy-review-importance.spec.ts test/policy-field-diff.spec.ts \
  test/policy-review-decision.spec.ts test/policy-review-eligibility.spec.ts \
  test/youth-center-policy-hash.spec.ts test/admin-validation.spec.ts \
  --json --outputFile=/tmp/mvp3-step2-tests.json
npm run typecheck
npm run build --workspace apps/api
git diff --check
```

- 관련 **6개 스위트, 466개 테스트 전부 통과**, 실패, 건너뜀과 todo 0건. 신규 중요도 104개, 기존 필드 비교 23개, 후보 생성 43개, 검수 조건 24개, 해시 40개와 관리자 입력 검증 232개다.
- shared, API와 웹의 전체 타입 검사 및 shared를 포함한 API 빌드 통과. 새 타입은 기존 API 응답에 필수 필드를 추가하지 않아 현재 HTTP와 웹 계약을 유지한다.
- 실행 결과는 `/tmp/mvp3-step2-tests.json`, `mvp3-step2-tests.log`, `mvp3-step2-typecheck.log`, `mvp3-step2-api-build.log`에 보관했다. 네 파일 모두 `/tmp/` 아래에 있다.

### 최종 상태와 다음 작업

API, DB 스키마와 Migration, 패키지 의존성, 환경설정 및 SPEC의 의미 변경은 없다. 순수 함수와 타입 추가 범위이므로 DB와 브라우저 회귀는 이번 Step에서 재실행하지 않았으며, Step 1의 전체 API와 핵심 웹 회귀 근거를 유지한다. 기존 컨테이너도 정지 상태를 유지했다.

Step 2의 새 변경은 미커밋 상태다. 다음 요청 대상은 **Step 3: 전체 대기 후보 조회와 정렬**이며, 이번 작업은 Step 2에서 중단한다.

핵심 코드 읽는 순서: shared `admin.ts`의 분류 타입 → `policy-review-importance.ts`의 필드 매핑과 함수 → `policy-review-importance.spec.ts`의 SPEC 대조와 예외 검증.

추천 커밋: `feat: 검수 변경 중요도 계산과 분류 테스트 추가`.

## 8. Step 3 전체 대기 후보 조회와 정렬 (2026-11-08)

사용자가 확인한 Step 2의 코드, 테스트와 문서 6개 파일을 `b1652ad`(`feat: 검수 변경 중요도 계산과 분류 테스트 추가`)로 커밋한 뒤 Step 3을 진행했다. PLAN Step 3, SPEC 3.2절, Step 2 완료 기록과 기존 검수 Repository 및 읽기 서비스의 구현을 대조했다. 승인된 설계를 변경할 충돌은 없었다.

### 구현과 적용 범위

- `policy-review.repository.ts`에 `findPendingReviewList`를 추가했다. PENDING 후보의 목록 메타정보, 기준본과 변경본을 한 SELECT로 조회한다. 제목, 유형과 원본 ID는 DB에서 먼저 필터링하며 COUNT, LIMIT과 OFFSET은 적용하지 않는다.
- 같은 Repository의 `createReviewListQuery`에 기존 제목 ILIKE 검색, `%`, `_`와 역슬래시 이스케이프, 유형과 원본 ID 조건 및 메타정보 SELECT를 모았다. 기존 목록과 새 전체 조회가 같은 검색 규칙을 사용한다. 기존 `findReviewList`의 두 SELECT와 최신 생성순 및 처리 이력 정렬은 유지한다.
- `policy-reviews-read.service.ts`에 `findPendingList`를 추가했다. 전체 후보에 Step 2의 중요도 함수를 적용하고 원문을 제외한 뒤 중요도 필터, 정렬, total과 페이지를 계산한다. 정렬 기준은 IMPORTANCE에서 중요 변경 → 신규 → 일반 변경 → 경미 변경, 생성 시각 오름차순과 ID 오름차순이다. OLDEST와 NEWEST는 각각 전체 생성 시각 오름차순과 내림차순이며 동률 ID는 모두 오름차순이다.
- 날짜는 정렬이 끝날 때까지 Date로 유지하고 최종 페이지에서 ISO 문자열로 변환한다. UUID는 소문자 문자열로 비교해 로케일의 영향을 피한다. 결과 0건이면 totalPages=0, 초과 페이지는 빈 items와 실제 total을 반환한다.
- 새 조회의 조건과 분류 포함 응답 타입은 해당 읽기 서비스에 두었다. 이 타입은 현재 서비스와 테스트에서 사용한다. 공유 DB 행 타입은 기존 Repository의 목록 행 타입 옆에 배치했다. 새 통합 테스트는 기존 DB 테스트와 같은 `apps/api/test/`에 추가했다.

현재 컨트롤러는 기존 `findList`를 계속 호출한다. 새 중요도 조건과 세 정렬, 100건 페이지를 HTTP와 연결하는 작업은 Step 4다. 이번 Step에서 기존 API의 query 검증이나 목록과 상세 응답에 새 필드를 적용하지 않았다.

### 실제 검증

운영 DB와 분리한 `postgres:17.11-bookworm` 임시 컨테이너 `youth-mvp3-step3-db`에서 실제 Migration과 독립 테스트 스키마를 사용했다. 실제 외부 API는 호출하지 않았다.

새 `policy-review-pending-list.integration.spec.ts`의 **19개 테스트**가 통과했다.

| 검증 | 확인 결과 |
| --- | --- |
| T3-09 | 중요도 네 그룹과 그룹 내 오래된 순, OLDEST와 NEWEST, 세 정렬의 동률 UUID 순서 일치 |
| T3-10 | 경미 후보 41건과 중요 후보 1건에서 기존 생성순의 세 번째 페이지에 있던 중요 후보가 중요도순 첫 행에 포함. HIGH 필터의 total=1과 단일 SELECT 확인 |
| T3-11 | 0건, 초과 페이지, 21건에서 처리 후 20건으로 줄어 마지막 페이지가 감소하는 경우 일치. 내부 100건 페이지의 101건 전체를 두 페이지로 나눠 중복과 누락 0건 확인 |
| 조회 자료의 일관성 | 전체 SELECT 직후 새 후보가 저장돼도 해당 응답의 total과 항목은 같은 조회 결과에서 계산. 다음 요청에서 새 후보 반영 |
| 검색과 응답 | 대소문자를 무시한 제목 검색, 특수 문자 이스케이프, 유형과 원본 ID 및 중요도 AND 필터, 종료 후보 제외, 당시 제목과 분류 요약, 원문 비포함 확인 |
| 읽기와 기존 HTTP | 새 조회 전후 공개본, 원본과 검수 행 일치. DB 오류를 성공이나 0건으로 바꾸지 않음. 기존 관리자 HTTP 목록 및 상세 회귀 41개와 두 SELECT 기준 통과 |

실행 명령:

```bash
# DATABASE_URL은 격리 테스트 DB, API 키는 합성값, 스케줄은 false로 전달
npm run test --workspace apps/api -- --runTestsByPath \
  test/policy-review-pending-list.integration.spec.ts \
  test/admin-reviews.integration.spec.ts test/policy-review-importance.spec.ts \
  test/policy-field-diff.spec.ts test/admin-validation.spec.ts \
  --json --outputFile=/tmp/mvp3-step3-tests.json
npm run typecheck
npm run build --workspace apps/api
git diff --check
```

관련 **5개 스위트, 419개 테스트 모두 통과**, 실패, 건너뜀과 todo 0건, 약 10초다. 신규 전체 대기 19개, 기존 HTTP 조회 41개, 중요도 104개, 필드 비교 23개와 관리자 입력 검증 232개를 포함한다. shared, API와 웹의 전체 타입 검사 및 shared 선행 빌드를 포함한 API 빌드도 통과했다.

테스트 종료 후 잔여 스키마, Advisory Lock과 별도 DB가 각각 0개임을 확인하고 임시 컨테이너와 전용 볼륨을 제거했다. 기존 프로젝트의 웹, API와 DB는 정지 상태를 유지했다. 결과는 `/tmp/mvp3-step3-tests.json`, `/tmp/mvp3-step3-tests.log`, `/tmp/mvp3-step3-typecheck.log`, `/tmp/mvp3-step3-api-build.log`, `/tmp/mvp3-step3-test-cleanup.json`에 보관했다.

### 최종 상태와 다음 작업

API와 공용 계약, DB 스키마 및 Migration, 의존성, 환경설정과 SPEC 의미의 변경은 없다. 새 조회는 실제 DB에서 서비스 메서드를 호출해 검증했으며 새 HTTP 계약과 화면은 아직 미연결이다. 화면의 마지막 유효 페이지 복구는 Step 5, 5,000건 성능과 메모리 측정은 Step 7에서 수행한다.

Step 3의 변경은 미커밋 상태다. 다음 요청 대상은 **Step 4: 검수 조회 API와 계약 연결**이며 이번 작업은 Step 3에서 중단한다.

핵심 코드 읽는 순서: `policy-review.repository.ts`의 `findPendingReviewList`와 공통 검색 쿼리 → `policy-reviews-read.service.ts`의 `findPendingList` → `policy-review-pending-list.integration.spec.ts`의 순서, 페이지와 조회 일관성 검증.

추천 커밋: `feat: 검수 대기 전체 조회와 중요도 정렬 추가`.

## 9. Step 4 검수 조회 API와 계약 연결 (2026-11-09)

사용자가 확인한 Step 3의 구현, 주석과 테스트 및 문서 5개 파일을 `b4352b9`(`feat: 검수 대기 전체 조회와 중요도 정렬 추가`)로 커밋한 뒤 Step 4를 진행했다. PLAN Step 4, SPEC 2.3절, 3.1절과 7.1~7.2절 및 기존 HTTP 테스트를 대조했다. 아래 변경은 승인된 SPEC의 적용이며 설계 의미 변경은 없다.

### API와 공용 계약

| 대상 | 적용한 동작 |
| --- | --- |
| 대기 목록 | status 생략 또는 PENDING이면 전체 대기 조회로 연결. 중요도와 세 정렬을 받고 기본 IMPORTANCE, limit은 20/50/100만 허용 |
| 대기 입력 검증 | NEW와 특정 중요도 조합, 잘못된 enum, 중복 query 키와 배열, 알 수 없는 키 및 page×limit의 안전한 정수 범위 초과를 400으로 거부 |
| 처리 이력 | 기존 limit 1~50과 상태별 정렬 유지. 중요도 필터와 sort는 받지 않으며 응답에는 보관 스냅샷의 현행 분류 요약 추가 |
| 상세 | 기존 응답의 review에 같은 중요도, 미분류 필드와 분류 경고 추가. 기존 changedFields, 스냅샷과 검수 가능 여부는 유지 |
| 누락과 공개 조회 | 기존 query와 응답, 개수 제한을 유지 |

- shared `admin.ts`에 `ReviewSort`, `AdminReviewQuery`의 importance와 sort를 추가하고 `ReviewListItem`이 `ReviewClassification`을 포함하도록 연결했다. `index.ts`에서 정렬 타입을 내보낸다.
- `admin.schema.ts`는 PENDING과 이력의 limit 및 허용 조건을 구분한다. 대기에만 IMPORTANCE 기본값과 페이지 곱셈 검증을 적용하며 이력과 누락의 기존 페이지 입력 범위는 유지한다.
- 기존 컨트롤러와 Zod 파이프를 통해 새 계약이 적용된다. 읽기 서비스의 `findList`에서 대기는 Step 3의 `findPendingList`, 이력은 기존 조회로 분기한다. 임시 내부 조회 조건과 결과 인터페이스는 새 공용 계약으로 통합했다.
- 이력 Repository는 페이지에 포함된 두 스냅샷을 메타정보와 함께 읽는다. 서비스는 대기, 이력과 상세에 같은 중요도 함수를 적용하고 목록 응답에서 원문을 제외한다. 대기는 SELECT 한 번, 이력은 기존 COUNT와 페이지 SELECT 두 번이며 항목별 추가 조회는 없다.

### 검증 환경과 실행

이번 세션은 WSL의 Docker 연결이 사라졌고 Windows Docker CLI에서도 Linux 엔진의 named pipe가 없어 컨테이너 검증을 시작할 수 없었다. 기존 컨테이너와 볼륨을 조작하지 않았다.

대신 공식 PostgreSQL 17.11 소스와 SHA-256 파일을 받아 일치 여부를 확인하고 `/tmp/mvp3-step4-postgres/`에만 빌드했다. 빌드 도구 bison, flex와 m4도 같은 임시 폴더에 추출했다. 시스템 설치와 프로젝트 패키지 추가는 없다. 임시 설치는 `--without-icu --without-readline`, DB는 C.UTF-8과 UTF8이며 별도 데이터 디렉터리와 임의의 로컬 포트를 사용한다. 실제 서버의 `server_version=17.11`을 확인하고 테스트 DB `mvp3_step4`를 생성했다. 운영 DB와 외부 온통청년 호출은 사용하지 않는다.

실행 명령:

```bash
npm run test --workspace apps/api -- --runTestsByPath \
  test/admin-validation.spec.ts test/policy-review-importance.spec.ts \
  --json --outputFile=/tmp/mvp3-step4-unit.json
npm run typecheck
npm run build --workspace apps/api
# DATABASE_URL은 별도 PostgreSQL 17.11, 스케줄 false와 합성 API 키를 환경변수로 전달
npm run test --workspace apps/api -- --json --outputFile=/tmp/mvp3-step4-tests.json
git diff --check
```

단위 2개 스위트 364개, 전체 타입 검사와 API 빌드가 통과했다. 최종 전체 API와 DB 회귀는 **81개 스위트, 2,540개 테스트 모두 통과**, 실패, 건너뜀과 todo 0건, 약 94초다. 기존 공개, 인증, 개별 검수, 수집과 실제 Next.js 프로덕션 프록시 회귀를 포함한다. Node VM Modules 및 기존 TypeORM 내부 pg 동시 query 경고는 있었으나 테스트 실패는 없다.

직접 관련한 HTTP 검수 조회 61개, 관리자 입력 검증 260개, 관리자와 공개 데이터 격리 47개, 누락 조회 38개와 공개 검색 통합 36개도 최종 전체 결과에서 모두 통과했다. T3-07~08과 T3-12의 이번 API 적용 범위를 충족했으며 화면과 성능의 최종 인수는 후속 Step에서 확인한다.

종료 전 잔여 테스트 스키마, Advisory Lock과 별도 DB가 각각 0개임을 확인했다. 이번 임시 PostgreSQL 서버를 정상 종료하고 해당 데이터 및 소켓 디렉터리를 제거했다. 시스템의 기존 PostgreSQL과 운영 DB는 조작하지 않았다. `git diff --check`도 통과했다.

결과는 `/tmp/mvp3-step4-` 접두사의 `unit.json`, `unit.log`, `tests.json`, `tests.log`, `typecheck.log`, `api-build.log`, `test-cleanup.json`에 보관했다. PostgreSQL 소스, 체크섬과 빌드 및 서버 로그는 `/tmp/mvp3-step4-postgres/`에 남겼으며 실행 중인 테스트 서버는 없다.

검증 대응:

| SPEC 검증 | 위치와 확인 대상 |
| --- | --- |
| T3-07 | `admin-reviews.integration.spec.ts`: 목록과 상세 분류 일치, 과거 승인, 거절과 대체 이력에서 현재 원본과 공개본이 변해도 보관 기준과 분류 유지 |
| T3-08 | 같은 HTTP 테스트와 `admin-validation.spec.ts`: 제목, 유형, 중요도와 원본 ID의 AND, 잘못된 조합 및 중복 키와 범위 오류를 DB 조회 전에 거부 |
| T3-12 | 같은 HTTP 테스트: 101건의 대기를 20/50/100건으로 조회, 대기의 10건 거부와 이력의 1/10/50건 및 최대 50건 유지. 기존 누락과 공개 회귀 함께 확인 |

### 다음 작업

DB 스키마와 Migration, 외부 패키지, 환경설정 및 인증과 Origin 검사 의미는 바꾸지 않았다. 화면 코드는 이번 범위에 포함하지 않는다. 기존 화면의 중요도 표시와 필터, 정렬 및 20/50/100건 선택은 Step 5에서 연결한다. 대기의 기존 10건 요청은 이번 API부터 400이다.

Docker 엔진이 없어 기존 사이트의 실행 상태와 컨테이너 반영은 확인하지 않았다. 실제 HTTP 검증은 격리 DB와 새 NestJS 앱에서 수행하며 웹 인수와 성능 측정은 각각 담당 후속 Step에 남긴다.

Step 4 변경은 미커밋 상태다. 다음 요청 대상은 **Step 5: 중요도 표시와 목록 조작 화면**이다.

핵심 코드 읽는 순서: shared `admin.ts`와 `admin.schema.ts` → `policy-reviews-read.service.ts`의 대기 및 이력 분기와 상세 분류 → `policy-review.repository.ts`의 이력 스냅샷 조회 → HTTP 통합 테스트.

추천 커밋: `feat: 검수 조회 API에 중요도 필터와 분류 계약 연결`.

## 10. Step 5 중요도 표시와 목록 조작 화면 (2026-11-09)

사용자가 확인한 Step 4의 구현, 테스트와 문서 10개 파일을 `7f0ac4c`(`feat: 검수 조회 API에 중요도 필터와 분류 계약 연결`)로 커밋한 뒤 Step 5를 진행했다. PLAN Step 5, SPEC 2~3장과 8.1절 및 기존 목록과 상세 화면을 대조했다. Sites의 로컬 미리보기 절차를 적용했으며 기존 저장소와 Docker 환경을 사용했다.

### 구현과 파일 배치

- `reviews/page.tsx`에 유형, 변경 중요도, 세 정렬과 20/50/100건 선택을 연결했다. 기본은 중요도순과 20건이다. 검색과 조건 변경은 1페이지부터 조회하고 신규 선택 시 중요도를 전체로 정리해 비활성화한다. 조건 초기화는 검색어, 유형과 중요도 및 정렬을 기본값으로 돌린다.
- 대기 기간은 생성 시각으로 계산하고 미래 시각을 0으로 보정한다. 1분 미만은 방금, 이후 분, 시간과 일 단위로 내림 표시하며 1분마다 갱신한다. 기존 한국 등록 시각도 함께 유지한다.
- 초과 페이지이고 total이 양수면 마지막 유효 페이지로 한 번만 이동한다. 그 재조회에서도 페이지가 줄면 오류와 수동 재시도로 이어가며 자동 복구를 반복하지 않는다. 이전 응답은 현재 화면을 갱신하지 않는다.
- 같은 폴더의 `review-classification.tsx`에 목록과 상세가 공유하는 분류 배지 및 응답 형식 검사를 뒀다. 신규, 변경 [중요], 변경 [일반]과 변경 [경미]를 표시하고 잘못된 분류 응답은 정상 목록이나 상세로 표시하지 않는다.
- `reviews/[id]/review-detail.tsx`에 미분류 필드와 스냅샷 분류 경고를 추가했다. 필드명은 React 텍스트로 렌더링하며 기존 검수 가능 여부, 원문 비교와 승인 및 거절 동작을 유지한다.
- `admin.css`에 중요도별 색상과 대기 기간 강조, 비활성 선택 표시를 추가했다. 모바일은 선택 상자가 최소 120px을 확보하며 두 열로 배치되고 더 좁으면 줄을 바꾼다.

체크박스, 세션 저장과 복원 및 인증 재확인 동작은 이번에 확장하지 않았다. 각각 계획된 담당 Step에서 연결한다. API, DB 스키마와 Migration 및 패키지 의존성 변경은 없다.

### 브라우저 검증과 보완

새 `apps/web/test/admin-importance.live.mjs`는 PostgreSQL 17.11의 격리 스키마, 실제 NestJS와 별도 Next.js 프로덕션 프록시 및 Chromium을 준비한다. 합성 계정과 대기 105건을 사용한다. 기존 목록, 상세와 접근성 테스트 세 파일의 고정 자료도 새 분류 계약과 표시 문구에 맞췄다.

| 검증 | 실제 확인 |
| --- | --- |
| 목록 조작 | API의 총 105건과 항목 순서가 화면에 일치. 20/50/100건, 중요도와 유형, 세 정렬, 빈 결과와 초기화 확인 |
| 신규와 중요도 조합 | 중요 선택 후 신규로 전환하면 중요도가 전체로 정리되고 비활성화. 실제 API가 200으로 신규 34건 반환 |
| 상세 분류 | 네 분류, 미분류 키와 스냅샷 경고 표시. `<script>` 형태의 필드명도 텍스트로 표시하고 script 요소 0개 |
| 초과 페이지 | 축소 응답을 모의로 주입해 1 → 6 → 2페이지 요청과 마지막 유효 페이지 복구 확인. 재차 축소돼도 추가 자동 요청 없이 오류 표시 |
| 대기 기간 | 고정 시계에서 미래, 1분 미만, 분, 시간과 일 표시 및 1분 경과 후 갱신 확인. 이 항목의 시간과 페이지 축소 응답은 모의 자료이며 실제 외부 호출 근거와 구분 |
| 모바일 | 390px 화면의 100건 조회, 상세 경고와 가로 넘침 없음. 선택 상자 최소 너비 및 최종 실제 사이트 스크린샷 확인 |
| 기존 화면 | 목록, 상세와 접근성 **72개 테스트 통과**. 로딩, 연결 오류와 429, 손상 응답, 재시도, 인증 종료, 늦은 응답, 키보드와 모바일 및 기존 개별 검수 확인 |

최종 결과는 **기존 72개와 신규 화면 5개, 총 77개 고유 시나리오 확인**이다. 새 실행기의 기존 회귀 호출은 집계용 상위 테스트이므로 별도 시나리오로 더하지 않았다. 타입 검사와 API 빌드 및 Docker의 API와 웹 프로덕션 빌드도 통과했다.

최초 실행에서는 검증기의 페이지 선택자가 관리자 메뉴의 aria-current까지 선택했고, 하위 Node 테스트가 부모 실행 표시를 물려받아 실제 회귀를 건너뛰는 문제가 있었다. 페이지 선택자를 페이지 영역으로 한정하고 하위 실행 환경을 분리했으며 실제 실행 건수도 검사한다. 이후 기존 테스트 한 개의 query 기대값에 새 sort 조건을 반영하고 기존 72개를 재검증했다. 통과한 새 화면 5개는 유지하며 범위별 결과를 합산했다.

실제 사이트의 모바일 이미지를 확인하면서 선택 값이 좁게 잘리는 점을 발견했다. 최소 너비와 두 열 배치로 수정한 뒤 해당 모바일 시나리오를 격리 실제 API에서 다시 통과했고 웹만 최종 빌드로 재생성했다.

실행 명령:

```bash
npm run typecheck
npm run build --workspace apps/api
# apps/web에서 격리 DB URL, 합성 API 키, Playwright와 임시 브라우저 라이브러리를 환경변수로 전달
node --test test/admin-importance.live.mjs
node --test --test-name-pattern='기존 목록' test/admin-importance.live.mjs
node --test --test-name-pattern='모바일에서' test/admin-importance.live.mjs
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build api web
node /tmp/mvp3-step5-preview.cjs
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build web
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml up -d --no-deps --no-build --wait --wait-timeout 90 web
node /tmp/mvp3-step5-site-check.mjs
git diff --check
```

기존 Playwright 1.64.0과 Chromium을 사용했다. 누락 시스템 라이브러리는 `/tmp/mvp3-step5-browser/`에만 추출하고 한국어 화면 확인에는 Windows의 기존 맑은 고딕을 연결했다. 테스트용 합성 로그인 자료는 임시 파일로 전달하고 검증 후 제거했다. 운영 인증값은 출력하거나 새 파일에 저장하지 않았다.

### 로컬 사이트 반영과 최종 상태

이번 세션에서는 Docker 엔진 접근이 복구됐다. 기존 DB 컨테이너와 볼륨을 유지한 채 시작하고, 실제 사이트에 Step 4 API가 적용되도록 API와 웹을 새 이미지로 재생성했다. `.env`는 수정하지 않았으며 관리자 자격, DB 연결, Origin과 자동 수집 설정을 전후 대조해 동일함을 확인했다. Compose JSON의 해시 달러 이스케이프는 출력 형식 차이로 확인한 뒤 정규화하고 실제 컨테이너 환경변수까지 대조했다.

반영 전후 공개 3,391건, 원본 3,963건, 검수 1,056건, 지역 537건과 Migration 3개의 전체 행 체크섬 및 수집 파일 로그 해시가 모두 동일하다. 실제 `http://localhost:3000`에서 로그인, 대기 1,054건, 기본 중요도 정렬과 표시 개수, 목록과 상세 배지 일치 및 모바일을 확인했다. 실제 사이트의 승인과 거절 POST는 0회이며 수집도 실행하지 않았다. API, 웹과 DB는 모두 healthy로 계속 실행한다.

테스트의 잔여 스키마, Advisory Lock과 별도 DB가 각각 0개임을 확인하고 임시 PostgreSQL 컨테이너와 전용 볼륨을 제거했다. 실제 API 회귀는 Step 4의 전체 2,540개 통과 근거를 유지하고 이번에는 화면 영향 범위를 검증했다.

근거는 `/tmp/mvp3-step5-` 접두사의 `typecheck.log`, `api-build.log`, `browser.second.log`, `browser-final.log`, `existing-browser.log`, `mobile-final.log`, `compose-build.log`, `web-final-build.log`, `preview.json`, `site-check.json`, `test-cleanup.json`이다. 최종 실제 사이트의 이미지는 `site-desktop.png`, `site-detail.png`, `site-mobile.png`에 보관했다.

Step 5 변경은 미커밋 상태다. 다음 요청 대상은 **Step 6: 검수 목록의 탐색 상태 복원과 인증 재확인**이며 이번 작업은 Step 5에서 중단한다. 전체 목록 5,000건의 성능 측정과 목록 기능 인수는 Step 7에 남긴다.

핵심 코드 읽는 순서: `reviews/page.tsx`의 조회 조건과 페이지 복구 → `review-classification.tsx`의 배지와 검증 → `reviews/[id]/review-detail.tsx`의 분류 안내 → `admin-importance.live.mjs`의 실제 API 연결과 오류 재현.

추천 커밋: `feat: 검수 목록 중요도 필터와 상세 분류 화면 연결`.


## 11. 별도 요청 — 관리자 목록과 인증 UX 개선 (2026-11-17)

사용자 확인을 마친 Step 5를 `a2123a3` (`feat: 검수 목록 중요도 필터와 상세 분류 화면 연결`)으로 먼저 커밋했다. 이후 이번 사용자 요청에 따라 관리자 목록 표시 개수 통일, 창 복귀 시 깜빡임 제거와 표 중심 디자인을 별도 변경으로 진행했다.

### 변경 내용

- 검수 대기, 처리 이력, 같은 정책의 처리 이력과 누락 정책은 모두 20/50/100건(기본 20)으로 조회한다. 공용 Zod 스키마와 화면 선택값을 맞추고 기존 10건 등 다른 값은 400으로 거부한다. 이력 정렬, 누락 판정과 공개 API는 유지한다.
- 기존 최대 50건은 MVP2 계약을 보존한 결과였다. DB 구조나 Repository의 조회 방식 변경 없이 입력 계약과 선택값을 바꾸면 되므로 표시 개수를 통일했다.
- 깜빡임은 `admin-session.tsx`가 경로 이동과 focus/visibilitychange마다 인증 상태를 checking으로 바꾸고 identity를 제거해 하위 화면을 해제한 것이 원인이었다. 최초 인증은 계속 보호하고, 로그인 후 재확인은 기존 화면과 메모리를 유지한 채 수행한다.
- 창 복귀 이벤트는 100ms 동안 합치고 진행 중인 인증 조회와 늦은 응답을 방어한다. 연결 오류, 시간 초과, 잘못된 응답과 5xx는 작업 화면을 유지하고 재확인 안내를 제공한다. 429는 Retry-After의 초 또는 HTTP 날짜까지 재확인 버튼과 창 복귀 조회를 제한한다. 실제 401, 서버가 알려준 만료 시각과 로그아웃 성공은 보호 화면을 제거한다.
- 세 목록은 실제 HTML table, 열 제목과 행 제목으로 표시한다. 본문 폭은 최대 1440px이며 상단 헤더도 같은 폭으로 정렬했다. 둥근 모서리와 상단 여백을 줄이고 제목, 유형/중요도, ID와 시각을 일정한 열에 배치한다. 긴 제목과 사유는 한 줄로 줄여 표시하며 원래 텍스트와 제목 툴팁, 검수 상세 링크를 유지한다.
- 좁은 화면은 표 안에서 가로 이동하고 검색 조건은 줄바꿈한다. 표 영역에는 키보드 초점과 테두리 표시를 제공한다. 거절과 대체 사유 및 공개본/대기 링크도 각각의 열에 유지한다.
- [Carbon Data Table](https://v10.carbondesignsystem.com/components/data-table/usage/)과 [GOV.UK Table](https://design-system.service.gov.uk/components/table/)의 열 정렬, 검색 도구와 의미 있는 표 구조를 참고했다. 외부 UI 패키지는 추가하지 않았다.

### 파일과 문서 범위

공용 `admin.schema.ts`, 웹 `admin-session.tsx`, `admin.css`, 세 목록 화면과 관련 테스트를 수정했다. PRD 3.3절과 MVP3 SPEC 3.1절, 7.1절과 8.1절 및 검증 기준을 맞췄다. 아직 구현되지 않은 수집 기록 목록도 향후 20/50/100건을 받도록 query 명세와 타입 예시를 맞췄으며 수집 기능 구현은 진행하지 않았다. MVP2 문서와 이전 Step 검증 기록은 당시 이력으로 보존한다.

DB 스키마, Migration, 의존성, 관리자 계정과 환경 파일은 변경하지 않았다. PLAN Step 6은 공통 인증 항목만 완료로 표시했다. 탐색 조건 sessionStorage 저장과 복원은 남아 있으므로 Step 6 전체를 완료로 표시하지 않는다.

### 검증

| 실행 또는 확인 | 결과 |
| --- | --- |
| `npm run typecheck` | shared, API와 web 통과 |
| API `admin-validation.spec.ts`, `admin-reviews.integration.spec.ts`, `admin-missing-policies.integration.spec.ts` | 격리 PostgreSQL 17에서 3개 suite, 361개 테스트 통과 |
| 웹 `node --test test/admin-importance.live.mjs` | 실제 Next.js 프로덕션 프록시와 NestJS 사용. 관리자 6개 브라우저 파일의 130개 회귀와 직접 API/화면 흐름 5개, 총 135개 시나리오 통과. 묶음 실행 항목은 중복 집계하지 않음 |
| 공통 인증 | 창 복귀 이벤트 중복, 대기/성공 중 같은 DOM과 입력 유지, 503/연결 오류/손상 응답 후 재확인, Retry-After 제한과 기존 최초 보호/401/만료/로그아웃 검증 |
| 표와 탐색 | 다섯 열, 기본 50px 행 높이 일치, 검색과 20/50/100건, 세 정렬, 상세 분류, 초과 페이지 복구, 모바일과 키보드 및 기존 개별 검수 회귀 통과 |
| Docker API/web 프로덕션 이미지 | 빌드 통과. 최종 CSS 조정 뒤 web 이미지를 다시 빌드해 반영 |
| 실제 `http://localhost:3000` | 기존 계정으로 로그인해 세 목록의 100건 조회, 창 복귀 후 같은 화면/입력 유지와 추가 목록 조회 없음, 모바일 표의 키보드 가로 이동 확인. 검수 처리 POST 0건 |
| 데이터와 실행 상태 | 반영 전후 policies, source_policies, policy_reviews, regions, migrations 건수와 전체 행 체크섬 동일. 환경설정과 볼륨 유지, 기존 DB 컨테이너 유지. web/API/db 모두 healthy |
| 정리와 변경 검사 | 테스트 스키마 잔여 0건 확인 후 이번 임시 DB 컨테이너와 볼륨 제거. `git diff --check` 통과 |

최종 브라우저 로그는 `/tmp/admin-ux-browser-verified.log`, 하위 회귀 로그는 `/tmp/mvp3-step5-existing-browser.log`, 실제 사이트 보고서는 `/tmp/admin-ux-site-check.json`, 배포 상태 대조는 `/tmp/admin-ux-deploy.json`에 남겼다. 데스크톱과 모바일 스크린샷(`/tmp/admin-ux-site-desktop.png`, `/tmp/admin-ux-site-mobile.png`)을 직접 확인했다. 실제 비밀번호와 인증 키를 보고서나 출력에 기록하지 않았다.

검증용 Next.js 첫 빌드는 기존 16.4.2 버전에 대한 보안 업데이트 권고로 중단되어, 도구가 안내한 동일 프로젝트 재시도를 한 번 적용했다. 일반 빌드 실패는 그대로 실패한다. 의존성 업그레이드는 이번 UI 변경에 포함하지 않았으며 해당 권고는 별도 검토 사항이다. 최초 sandbox 내 DB/브라우저 접속 실패와 표 전환 전 문구를 찾던 기존 테스트는 최종 성공 근거에서 제외했다.

이번 UX 변경은 아직 커밋하지 않았다. 추천 메시지는 `feat: 관리자 조회 개수 통일과 표 UI 및 인증 재확인 개선`이다.


## 12. 별도 요청 — 목록 작업 버튼과 열 너비 보정 (2026-11-17)

- 세 목록과 상세 내부의 같은 정책 이력에서 조건 초기화를 새로고침 왼쪽으로 이동했다. 공통 `admin-list-actions.tsx`가 두 버튼을 항상 같은 자리에 표시하며 조건이 없으면 초기화만 비활성화한다. 검색 조건 초안을 입력해도 필터 영역과 검색창의 너비가 바뀌지 않는다.
- 검색은 돋보기, 초기화는 X, 새로고침은 순환 화살표의 인라인 SVG를 사용한다. 검수 상세의 새로고침에도 같은 아이콘을 적용했다. 장식 아이콘은 접근성 이름에서 제외하고 기존 한국어 버튼 이름을 유지한다. 외부 패키지를 추가하지 않았다. 컴포넌트는 ARCHITECTURE 6장의 웹 모듈 내부 배치 기준에 따라 관리자 폴더에 둔다.
- 검색창과 선택 상자에서 파란 포커스 외곽선을 제거하고 회색 테두리를 표시한다. 다른 버튼과 링크의 키보드 초점 표시는 유지한다.
- 배지 옆의 `…`와 유형 잘림은 모든 td에 말줄임을 적용했던 결과였다. 말줄임을 제목과 긴 처리 사유에 한정하고 배지, ID와 시각은 전체 표시한다. 처리자는 넓힌 열에서 필요한 경우 줄바꿈해 전체 표시한다.
- 처리 이력은 상태 82px, 유형 68px, 외부 ID 172px, 처리 시각 160px, 처리자 168px을 확보하고 제목과 사유에 나머지를 배분한다. 상태와 유형은 가운데, 나머지는 왼쪽 정렬한다. 표 최소 폭은 1180px에서 1000px로 줄였다.
- 누락 목록은 상태 88px, ID 172px, 누락 횟수 112px, 시각 190px, 바로가기 148px을 확보한다. 누락 횟수는 가운데 정렬하고 바로가기 링크를 세로로 배치한다. 제목은 남은 공간에서 한 줄 말줄임하며 표 최소 폭을 1180px에서 920px로 줄였다. 실제 폭이 좁아 꼭 필요한 경우 표 안에서 가로 이동한다.

API와 DB 및 인증 로직을 변경하지 않았다. SPEC 8.1절의 실제 화면 기준을 맞췄다. 이번 요청에서도 커밋은 실행하지 않는다.

### 검증과 로컬 반영

- `npm run typecheck`와 최종 `npm run typecheck --workspace apps/web` 통과. 별도 Next.js 프로덕션 미리보기와 최종 Docker 웹 빌드 통과.
- 실제 localhost 웹에서 기존 세 목록 브라우저 테스트 중 검색 초안과 초기화, 표시 개수, 종료 상태와 사유, 공개본/대기 링크, 모바일의 긴 제목/ID/HTML 및 데스크톱 행 정렬을 선택 실행해 **10개 모두 통과**했다. 이번에는 API와 인증 로직을 수정하지 않아 이전 361개 API 및 135개 전체 브라우저 검증을 반복하지 않았다.
- 합성 목록과 실제 관리자 인증으로 초기화 활성화 전후 검색창 크기가 같은지, 초기화/새로고침 순서와 아이콘 3개, 검색창/선택 상자 포커스에 파란 외곽선이 없는지 확인했다. ID와 날짜, 배지가 셀 안에 전부 들어가며 긴 처리자 이름은 잘리지 않고 줄바꿈한다. 긴 제목과 사유만 말줄임한다.
- 1280px에서 세 목록의 표 가로 넘침이 모두 없고, 누락 목록은 1100px에서도 넘침이 없다. 390px에서는 페이지 전체 넘침 없이 표 영역 안에서 이동한다. 상태/유형과 누락 횟수의 정렬 및 기본 행 높이도 확인했다. 배지의 줄 높이와 수직 정렬을 명시해 짧은 배지가 행 높이를 흔들지 않게 했다.
- 웹 컨테이너만 새 이미지로 재생성했다. API와 DB의 컨테이너 ID가 전후 동일하며 세 서비스 모두 healthy다. 임시 미리보기 서버와 임시 프로젝트는 종료/정리했다. `git diff --check` 통과.

최종 로그는 `/tmp/admin-ui-refine-regression-final.log`, `/tmp/admin-ui-refine-production-check-final.log`, `typecheck.log`, `web-typecheck.log`, `web-final-build.log`, `web-up.log`이며 뒤의 네 파일도 `/tmp/admin-ui-refine-` 접두사를 사용한다. 세 목록의 데스크톱과 모바일 스크린샷도 같은 접두사로 남겼고 직접 확인했다. 실제 비밀번호와 쿠키는 출력하지 않았다.

현재 확인 주소는 `http://localhost:3000/admin/reviews`, `/admin/history`, `/admin/missing`이다. 이전 UX 변경과 이번 보정 모두 미커밋 상태로 유지한다.


## 13. 별도 요청 — 관리자 최종 너비와 글자 비율 조정 (2026-11-17)

- 관리자 본문과 공통 헤더를 `/policies`와 같은 `min(100% - 40px, 1080px)`로 맞췄다.
- 표 열 제목은 12→15px, 검색 입력과 placeholder, 선택 상자와 작업 버튼은 기본 16→13px로 조정했다.
- 검수 대기의 유형/중요도와 대기 기간을 헤더/본문 모두 가운데 정렬했다.
- 처리 이력의 처리자를 168→134px(약 20% 감소), 사유를 132px로 제한해 제목에 나머지 공간을 배분한다. 처리자는 긴 값에 말줄임을 적용하고 기존 title 속성으로 전체 값을 확인한다. 상태/유형 가운데 정렬은 유지한다.
- 누락 목록의 공개 상태를 헤더/본문 모두 가운데 정렬하고 누락 횟수 값을 700 굵기로 표시한다. 커진 헤더가 겹치지 않도록 해당 열 폭만 소폭 조정했다.

CSS와 화면 기준 문서만 수정했다. API, DB와 인증 및 조회 로직은 변경하지 않았다. 사용자 요청대로 전체 회귀를 반복하지 않고 웹 타입 검사/프로덕션 빌드와 변경한 화면의 너비, 글꼴, 열 크기/정렬만 확인한다.

검증: 웹 타입 검사와 Docker 프로덕션 빌드 통과. 실제 브라우저 한 번의 확인으로 `/policies`와 관리자 본문 너비 일치, 헤더 15px/조작부 13px, 세 화면 정렬, 처리자/사유 너비와 말줄임, ID/시각/배지 전체 표시 및 모바일 페이지 넘침 없음을 확인했다. 1280px에서 세 표 모두 가로 넘침이 없다. 로그와 스크린샷은 `/tmp/admin-final-sizing-` 접두사로 남겼다. 전체 API/브라우저 회귀는 실행하지 않았다. 웹 컨테이너만 반영했고 API와 DB는 유지한다. `git diff --check` 통과. 미커밋 상태다.


## 14. 별도 요청 — 사유 우선 배치와 가로 스크롤 제거 (2026-11-17)

- 표 헤더를 모두 13px로 통일했다.
- 처리 이력은 상태, 유형, 제목, 외부 ID, 처리자, 처리 내용/사유, 처리 시각 순서다. 제목 180px, 처리자 104px과 처리 시각 140px으로 줄이고 사유에 남은 공간을 배분한다. 사유는 말줄임 대신 줄바꿈해 전체 표시한다.
- 세 표의 최소 폭 제한과 가로 스크롤을 제거했다. 1000px 이하 화면에서는 셀의 data-label로 열 이름과 값을 세로 배치해 모든 항목을 유지한다.
- API와 DB 변경은 없다. 웹 타입 검사/빌드와 변경한 화면만 최소 확인한다.

검증 완료: 웹 타입 검사와 Docker 프로덕션 빌드 통과. 한 번의 브라우저 확인에서 헤더 13px, 이력의 마지막 열이 처리 시각임과 사유 열 292px(1280px 화면 기준), 긴 사유의 전체 줄바꿈을 확인했다. 세 목록 모두 1280/768/390/320px에서 페이지와 표의 가로 넘침이 없다. 기존 정렬과 ID/시각/배지 표시도 확인했다. 전체 회귀는 실행하지 않았다. 근거는 `/tmp/admin-reason-layout-` 접두사의 typecheck/build/up/check 로그와 스크린샷이다. 웹만 재생성해 실행하며 API와 DB는 유지한다. `git diff --check` 통과. 미커밋 상태다.


## 15. 별도 요청 — 제목 가변 폭과 처리 내용 고정 폭 (2026-11-17)

처리 이력의 제목 180px 지정은 제거하고 처리 내용/사유를 230px 고정 폭으로 바꿨다. 기본 데스크톱 표에서 제목이 남은 공간을 사용한다. 긴 사유 줄바꿈과 좁은 화면의 세로 배치는 유지한다. CSS와 관련 명세만 수정하며 API와 DB 변경은 없다. 웹 빌드와 해당 열 너비만 확인한다.

검증 완료: Docker 웹 빌드와 반영 통과. 처리 이력 한 화면만 1280px/1100px에서 확인했다. 처리 내용은 모두 230px로 고정되고 제목은 242px/222px로 유동적으로 표시되며 가로 스크롤이 없다. 전체 회귀와 별도 타입 검사는 반복하지 않았다(프로덕션 빌드의 타입 검사 통과). 근거: `/tmp/admin-title-flex-build.log`, `up.log`, `check.log`(뒤의 두 파일도 같은 접두사). 웹만 반영했고 API와 DB는 유지한다. `git diff --check` 통과. 미커밋 상태다.


## 16. 작업 단위 커밋 정리 (2026-11-17)

사용자 요청으로 최종 검수를 마친 변경을 다음 네 단위로 나눠 커밋했다.

1. `c3f56f5`: 관리자 목록 20/50/100건 계약, 화면 선택값과 API/브라우저 경계 테스트 및 관련 명세.
2. `1844c0d`: 로그인 후 백그라운드 인증 재확인, 화면/입력 보존, 오류 안내와 인증 브라우저 테스트 및 Step 6의 부분 완료 기록.
3. `2dcef5f`: 최종 표 배치와 공통 작업 버튼/아이콘, 1080px 본문, 글꼴/열 비율과 가로 스크롤 없는 반응형 표시. 관련 UI 검증과 PRD/SPEC 및 구현 기록 포함. PRD의 예전 모바일 가로 이동 설명도 최종 세로 표시와 일치시켰다.
4. 검증 도구: 실제 웹 프록시의 첫 빌드 보안 권고에 대한 한 번의 동일 빌드 재시도, 실패 로그 기록과 관리자 6개 브라우저 파일을 포함한 회귀 실행 범위 보강. 이 절도 해당 커밋에 포함한다.

11~15절의 미커밋 표기는 각 검수 시점의 진행 이력으로 보존한다. 해당 변경은 이제 모두 작업 단위로 커밋했다. 커밋 분리 과정에서 제품 코드는 변경하지 않았고, 기존 검증 결과를 유지하며 staged diff 검사와 검증 스크립트 구문 검사만 수행했다. 컨테이너와 DB는 변경하지 않았다.


## 17. Step 6 검수 목록의 탐색 상태 복원과 인증 재확인 (2026-11-17)

### 구현과 배치

- PLAN과 SPEC 8장, 8.1절 및 이전 완료 기록을 실제 코드와 대조했다. Step 1~5와 공통 인증 재확인은 완료되어 있었고, 남은 탐색 조건 저장과 복원을 구현했다. 설계 충돌은 없었다.
- `apps/web/app/admin/reviews/review-list-session.ts`에 목록 전용 타입, 기본값과 저장, 복원 및 삭제 함수를 배치했다. 검수 목록이 소유하는 화면 상태이므로 ARCHITECTURE 6장의 웹 내부 배치 기준에 따라 같은 폴더에 두고 인증 화면에서 삭제 함수를 재사용한다.
- `page.tsx`는 저장값 복원이 끝난 뒤 첫 목록 조회를 시작한다. 상세의 목록 링크와 브라우저 뒤로 가기, 새로고침에서 적용된 검색어, 유형, 중요도, 정렬, 표시 개수와 페이지가 복원된다. 검색 초안은 저장하지 않는다.
- SPEC의 `youth-kkultong:admin:review-list:v1` 키와 version 1 형식을 사용하고 전체 유형과 중요도는 NULL로 저장한다. 손상된 JSON, 다른 버전, 누락 필드, 타입, 허용값, 검색어 길이와 안전한 페이지 범위를 검사한다. 잘못된 저장값은 기본 조건을 사용하고 신규와 특정 중요도 조합은 중요도를 전체로 정리한다.
- 저장소 읽기, 쓰기와 삭제가 실패해도 화면의 메모리 조건으로 사용한다. `admin-session.tsx`의 인증 401, 보호 API의 401, 서버 만료 시각과 로그아웃 성공에서 저장값을 삭제한다. 일시적인 인증 오류와 로그아웃 실패는 저장값과 기존 작업 화면을 유지한다.
- 기존 목록과 인증 브라우저 테스트를 새 저장 계약에 맞추고 복원 및 실패 시나리오를 추가했다. `admin-recovery.live.mjs`의 기존 저장소 비사용 검사는 새 탐색 키만 허용하도록 정정했다. 결과와 인증값을 저장하는 기능은 추가하지 않았다.

### 검증과 로컬 반영

| 검증 | 결과 |
| --- | --- |
| `npm run typecheck` | shared, API와 web 통과 |
| 목록과 인증 브라우저 테스트 | 최초 51개 통과, 보강 및 추가 후 7개 선택 검증 통과. 중복 5개를 제외한 총 53개 시나리오 통과 |
| T3-14 | 검색, 유형, 중요도, 정렬, 개수와 페이지를 변경한 뒤 상세 링크 복귀, 뒤로 가기와 새로고침에서 복원. 복원한 조건으로 최초 GET 1회, 검색 초안 제외 확인 |
| T3-15 | 손상 JSON, 버전, 필드 누락과 잘못된 값 12종 및 신규+중요도 조합, 저장소 읽기/쓰기/삭제 차단에서 정상 사용 확인 |
| 공통 인증 | 최초 보호, 401과 만료 및 로그아웃 시 삭제, 재확인 대기와 성공 및 503/연결 오류/손상 응답/429 중 화면과 입력 및 저장값 유지, 로그아웃 실패 후 재확인과 성공 시 삭제 확인 |
| 실제 API 연결 | 기존 DB 목록에서 오래된 순과 페이지를 선택하고 실제 상세 복귀 및 새로고침 후 같은 행 순서와 조건 확인. 한국어 글꼴 설정 후 해당 시나리오를 한 번 더 통과 |
| `node --test test/admin-recovery.live.mjs` | 별도 일회용 PostgreSQL 17과 합성 계정에서 실제 승인/거절 COMMIT 후 응답 유실 회귀 2개 통과. 실제 운영 데이터와 분리 |
| Docker 웹 빌드와 반영 | 빌드 통과, 기존 web만 새 이미지로 재생성. API와 DB 유지, 세 서비스 healthy |
| 정리와 변경 검사 | 검증 스키마 잔여 0개 확인 후 이번 일회용 DB 제거. `git diff --check` 통과 |

브라우저는 기존 Playwright 1.64.0과 Chromium 및 `/tmp/admin-ux-browser/`의 시스템 라이브러리를 사용했다. 로컬 계정은 기존 로그인 파일에서 읽고 자격이나 쿠키를 출력하지 않았다. 실제 사이트에서는 목록, 상세 조회와 인증만 수행했고 승인, 거절과 수집은 실행하지 않았다.

실행 명령(웹 테스트는 `apps/web`에서 필요한 기존 브라우저 경로와 로그인 파일 경로 또는 합성 테스트 환경을 주입):

```bash
npm run typecheck
node --test --test-concurrency=1 test/admin-reviews.browser.mjs test/admin-auth.browser.mjs
node --test --test-concurrency=1 --test-name-pattern='실제 목록 API|창 복귀의 인증|인증 재확인|로그아웃 실패' test/admin-reviews.browser.mjs test/admin-auth.browser.mjs
node --test test/admin-recovery.live.mjs
node --test --test-name-pattern='실제 목록 API' test/admin-reviews.browser.mjs
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build web
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml up -d --no-deps --no-build --wait --wait-timeout 90 web
git diff --check
```

로그는 `/tmp/mvp3-step6-` 접두사의 `typecheck.log`, `browser.log`, `browser-final.log`, `recovery.log`, `site.log`, `build.log`과 `up.log`다. 실제 복원 화면은 같은 접두사의 `restored.png`에 보관했다.

API 계약, DB, Migration, 의존성과 환경 파일 변경은 없다. SPEC의 의미를 바꾸지 않아 SPEC과 SPEC_SUMMARY는 유지하고 PLAN과 이 문서만 완료 상태로 갱신했다. Step 7의 5,000건 성능 측정과 목록 기능 인수는 이번 범위에 포함하지 않았다. 구현은 미커밋 상태이며 다음 Step은 별도 요청을 기다린다.

핵심 코드 읽는 순서: `review-list-session.ts`의 검증과 저장 형식 → `page.tsx`의 복원 대기와 조회 → `admin-session.tsx`의 인증 종료 정리 → `admin-reviews.browser.mjs`와 `admin-auth.browser.mjs`의 복원 및 인증 검증.

추천 커밋: `feat: 검수 목록 탐색 조건 복원과 인증 종료 시 정리`.


## 18. Step 7 검수 목록 기능 인수 (2026-11-17)

### 선행 커밋과 범위

사용자 확인과 커밋 요청에 따라 Step 6을 `6c53001` (`feat: 검수 목록 탐색 조건 복원과 인증 종료 시 정리`)로 커밋했다. 그다음 요청된 Step 7만 진행했다. PLAN, SPEC 3.2절과 8.1절, Step 6 완료 기록 및 실제 목록, 상세와 인증 코드를 대조했고 설계 충돌은 없었다.

제품 코드를 수정하지 않고 성능 통합 테스트와 실제 API 연결 브라우저 검증을 보강했다. `apps/api/test/admin-review-list-performance.integration.spec.ts`는 기존 API 통합 테스트와 같은 위치에서 격리 스키마, 실제 NestJS HTTP 및 PostgreSQL을 사용한다. 웹은 기존 `apps/web/test/admin-importance.live.mjs`에 전체 탐색 조건의 상세 복귀 및 새로고침 검증을 추가했다.

### 5,000건 성능과 메모리 (T3-13)

일회용 PostgreSQL 17.11에 원본 5,000건과 대기 5,000건을 준비했다. 중요, 일반과 경미 변경 및 신규를 각각 1,250건씩 만들고 변경 후보의 공개 기준본 3,750건은 실제 외래키와 내용 해시를 사용한다. 원문은 SPEC 분류표의 60개 필드와 긴 설명, 혜택, 신청 방법 및 제출 서류를 포함하며 JSON 크기는 12,245~12,251바이트(평균 12,251바이트)다. 원문 수집 API는 호출하지 않았다.

Node v24.18.0, Linux x64, AMD Ryzen 5 3600과 실행 환경에 노출된 CPU 2개에서 각 정렬을 준비 호출 1회 후 순차 20회 측정했다. limit은 최대 100건으로 두고 인증, 실제 DB 조회, 중요도 계산, 정렬 및 JSON 수신까지 HTTP 왕복 시간을 측정했다. p95는 20개 시간을 오름차순으로 정렬한 19번째 값이다.

| 정렬 | p95 | 최솟값~최댓값 | 요청당 SELECT | 판정 |
| --- | --- | --- | --- | --- |
| IMPORTANCE | 1,418ms | 823~1,617ms | 1회 | 2초 이내 통과 |
| OLDEST | 1,593ms | 867~1,794ms | 1회 | 2초 이내 통과 |
| NEWEST | 1,029ms | 781~1,101ms | 1회 | 2초 이내 통과 |

모든 호출에서 total=5,000, totalPages=50과 100개 응답, 반복 조회의 동일한 행 순서 및 원문 스냅샷 미포함을 확인했다. SQL은 한 번의 전체 SELECT이고 DB 페이지 분리나 쓰기 잠금은 없다.

메모리는 NestJS와 Jest가 공유하는 Node 프로세스 기준이며 DB와 브라우저는 제외한다. 측정 전/후 RSS는 439.0/648.9MiB, heapUsed는 203.8/280.7MiB다. 반복 호출 후 관측된 heapUsed 범위는 178.5~400.0MiB, OS가 기록한 프로세스 최대 RSS는 655.6MiB였다. 각 호출 후 rss, heapTotal, heapUsed, external과 arrayBuffers 및 원시 시간 표본을 보고서에 남겼다. 이 값은 테스트 실행기와 자료 준비를 포함하므로 운영 API 단독 메모리나 장기 누수 검증 결과로 해석하지 않는다. 기준을 충족해 조회 방식과 캐시 구조는 변경하지 않았다.

### 실제 API와 브라우저 인수

| 요구사항 | 검증 근거 |
| --- | --- |
| T3-07~08 | 실제 목록/상세의 분류 일치, 과거 스냅샷 유지, 검색 조합과 잘못된 query 및 인증 선검사 API 통과 |
| T3-09~10 | 세 정렬의 시간/UUID 동률 순서, 뒤쪽 중요 후보의 전체 분류 및 필터 후 페이지 분리 통과 |
| T3-11 | 0건과 초과 페이지, 처리 후 건수 감소 및 화면의 마지막 유효 페이지 단일 복구와 반복 복구 차단 통과 |
| T3-12 | 검수 대기와 이력 및 누락의 20/50/100건, 이력 정렬과 누락 계약 유지 통과 |
| T3-14 | 실제 검색어, CHANGED, NORMAL, NEWEST와 2페이지에서 상세 복귀 및 새로고침 후 동일 응답 확인. 복원한 조건으로 최초 GET 1회, 검색 초안 제외, 50건 변경 후 1페이지 및 재복원 통과 |
| T3-15 | 손상된 저장값과 잘못된 타입/범위, 신규+중요도 정리 및 저장소 접근 실패 회귀 통과 |
| 공통 인증과 좁은 화면 | 최초 보호, 재확인 중 같은 DOM/입력/저장값 유지, 오류/429와 실제 만료/401/로그아웃 구분, 키보드와 좁은 화면의 세로 표시 및 넘침 없음 통과 |

격리 API와 별도 Next.js 프로덕션 빌드 및 실제 rewrites 프록시를 사용했다. 기존 여섯 브라우저 파일의 회귀 149개와 직접 API 연결 시나리오 6개, 총 155개가 통과했다. 상위의 회귀 실행 래퍼는 중복 집계하지 않았다. 정상 탐색, 분류, 상세 복원은 실제 API 응답으로 검증했고 통신 오류, 손상 응답과 초과 페이지 감소 주입 등은 기존 모의 응답 테스트로 별도 검증했다.

### 실행과 정리

- `npm run typecheck`: shared, API와 web 통과.
- `npm run build --workspace apps/api`: 통과.
- API의 `admin-review-list-performance.integration.spec.ts`, `admin-reviews.integration.spec.ts`, `policy-review-pending-list.integration.spec.ts`, `admin-missing-policies.integration.spec.ts`: **4개 suite, 121개 테스트 통과**.
- 웹의 `node --test test/admin-importance.live.mjs`: **총 155개 시나리오 통과**, 검증용 Next.js 프로덕션 빌드 통과. 기존 Playwright 1.64.0과 Chromium 및 임시 시스템 라이브러리/한국어 글꼴 설정을 재사용했다.
- 테스트 스키마 잔여 0개 확인 후 이번 일회용 PostgreSQL 컨테이너를 제거했다. 임시 Next.js 프로젝트와 서버, 합성 계정 파일도 정리했다.
- `git diff --check` 통과. 실제 API, 웹과 DB는 모두 healthy로 유지한다. 화면과 제품 코드가 바뀌지 않아 기존 웹 빌드를 유지했고 실제 DB와 환경 파일은 수정하지 않았다.

API 명령은 저장소 루트에서 `npm run test --workspace apps/api -- --runTestsByPath` 뒤에 위 네 테스트의 `test/` 상대 경로를 전달했다. 웹 명령은 `apps/web`에서 실행했다. 두 실행 모두 이번 일회용 DB의 DATABASE_URL과 자동 수집 비활성화를 주입했고 브라우저에는 기존 실행 경로와 라이브러리 경로를 전달했다.

성능 표본과 장비/메모리 정보는 `/tmp/mvp3-step7-performance.json`, 로그는 같은 접두사의 `typecheck.log`, `api-build.log`, `api.log`, `browser.log`와 `existing-browser.log`에 남겼다. 격리 API 연결의 목록, 상세와 모바일 화면도 같은 접두사의 `list.png`, `detail.png`와 `mobile.png`로 보관했으며 모바일 화면을 직접 확인했다.

API 계약, DB 스키마, Migration, 의존성과 SPEC 의미의 변경은 없다. PLAN과 이 SUMMARY만 완료 상태로 맞췄고 SPEC 및 SPEC_SUMMARY는 유지한다. 이번 검증 범위의 남은 오류는 없다. Step 8의 일괄 검수 입력과 결과 타입은 다음 요청 대상으로 남기고 진행하지 않았다. Step 7의 테스트와 문서 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `admin-review-list-performance.integration.spec.ts`의 자료 준비와 HTTP 측정 → `admin-importance.live.mjs` 마지막의 실제 조건 복원 → 기존 `policy-reviews-read.service.ts`의 전체 분류와 마지막 페이지 분리.

추천 커밋: `test: 검수 목록 5000건 성능과 실제 탐색 흐름 인수`.


## 19. Step 8 일괄 검수 입력과 결과 타입 (2026-11-17)

사용자 요청으로 Step 7을 `1ee2b66` (`test: 검수 목록 5000건 성능과 실제 탐색 흐름 인수`)로 커밋한 뒤 Step 8만 진행했다. PLAN, SPEC 4.1절, 4.3절과 7.2절 및 실제 shared 계약을 대조했고 충돌은 없었다.

### 구현

- `packages/shared/src/admin.ts`에 `BatchReviewItem`, `BatchReviewRequest`, `BatchRejectRequest`, `BatchReviewStatusRequest`, `BatchReviewResult`, `BatchReviewResponse`와 `BatchReviewStatusResponse`를 정의했다. 상태 재조회 요청은 SPEC 7.1절의 `{ ids: string[] }`에 이름을 붙인 동일 계약이다.
- 후보별 결과는 SUCCESS일 때 기존 `ReviewActionResponse`, CONFLICT/FAILED/UNKNOWN일 때 code와 message를 갖는다. 전체 응답은 요청 순서의 items와 네 건수 집계를 표현한다. 상태 재조회 응답은 checkedAt과 found에 따른 현재 상태 또는 없는 ID를 구분한다.
- `admin.schema.ts`에 `batchReviewSchema`, `batchRejectSchema`, `batchReviewStatusSchema`를 추가했다. 기존 두 해시 검증과 거절 사유 스키마를 재사용하고, 요청 최상위와 후보 객체의 추가 속성을 거부한다.
- 신규 계약의 UUID는 검증 후 소문자로 바꾸고 정규화한 ID를 Set으로 비교한다. 중복과 잘못된 항목은 배열 위치를 포함한 Zod 오류를 반환한다. 후보와 ID는 1~100건, 공통 사유는 trim 후 1~1000자다. 기존 UUID와 개별 승인/거절 계약은 유지했다.
- 새 타입과 스키마는 `index.ts`에서 내보낸다. 테스트는 기존 관리자 입력 검증과 같은 API test 폴더의 `admin-batch-validation.spec.ts`에 배치하고 실제 공용 패키지 내보내기를 사용했다.

### 검증

| 명령 | 결과 |
| --- | --- |
| `npm run typecheck` | shared, API와 web 통과 |
| `npm run test --workspace apps/api -- --runTestsByPath test/admin-batch-validation.spec.ts test/admin-validation.spec.ts` | shared 빌드 및 2개 suite, 322개 테스트 통과. 신규 일괄 입력 62개, 기존 관리자 입력 260개 |
| `git diff --check` | 통과 |

T3-18의 입력 계약 범위에서 0/1/100/101건, 동일 ID와 대소문자 중복, 잘못된 UUID, 두 해시의 형식과 명시적 NULL 및 누락, 공통 사유 경계와 내부 원문, 추가 필드 및 구조 오류를 검증했다. 100건 중 한 항목의 해시가 잘못되면 전체 파싱이 실패하고 `items[57].contentHash` 등 정확한 위치가 반환됨을 확인했다. 기존 개별 UUID가 대문자를 보존하는 동작도 유지된다.

검증 로그는 `/tmp/mvp3-step8-typecheck.log`, `/tmp/mvp3-step8-tests.log`다. 이번에는 공용 타입과 입력 스키마만 준비했다. 실제 요청에 대한 HTTP 400과 업무 쓰기 0건은 신규 API를 연결하는 Step 12에서 검증하며, 집계와 순서의 실제 생성은 Step 11에서 검증한다.

기존 API 경로와 실행 동작, DB, Migration, 의존성 및 환경 파일 변경은 없다. 화면 변경이 없어 컨테이너 재생성은 수행하지 않았다. SPEC의 의미 변경 없이 PLAN과 SUMMARY의 완료 상태만 갱신했다. 이번 범위의 남은 문제는 없으며 Step 9의 본문 한도 적용은 진행하지 않았다. Step 8 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `admin.ts`의 일괄 요청과 결과 타입 → `admin.schema.ts`의 UUID 정규화와 중복 및 본문 검증 → `admin-batch-validation.spec.ts`의 경계와 오류 위치 검증.

추천 커밋: `feat: 일괄 검수 요청과 결과 계약 및 입력 검증 추가`.


## 20. Step 9 일괄 API의 본문 한도 (2026-11-17)

사용자 요청으로 Step 8을 `c39eba6` (`feat: 일괄 검수 요청과 결과 계약 및 입력 검증 추가`)로 커밋하고 Step 9만 진행했다. PLAN과 SPEC 7.3절을 실제 공통 설정, 요청 보호와 오류 필터에 대조했고 설계 충돌은 없었다.

### 구현

- `apps/api/src/common/request-protection.ts`에 `isBatchReviewRequest`를 추가했다. 세 일괄 POST의 정확한 경로만 일치시키고 query는 분리한다. 실제 Express 라우터처럼 경로 대소문자와 단일 끝 슬래시를 허용한다.
- `apps/api/src/main.ts`에서 해당 경로의 64KiB JSON 파서를 먼저 등록하고 기존 16KiB 파서를 뒤에 유지한다. 앞 파서가 읽기를 마친 본문은 기본 파서가 건너뛰므로 다시 작은 한도를 적용하지 않는다. 두 파서 모두 inflate=false와 실제 JSON 본문 존재 표시를 유지한다.
- 기존 본문 파서가 Content-Length와 실제 수신 바이트를 검사하도록 그대로 사용했다. 별도 버퍼 수집이나 외부 패키지는 추가하지 않았다.
- HTTP 통합 검증은 기존 요청 보호 테스트와 같은 API test 폴더의 `request-body-limits.spec.ts`에 배치했다. 운영 공통 설정과 실제 Express 라우터를 쓰는 DB 없는 테스트 컨트롤러에서 파서만 검증한다. Step 8 테스트 파일 끝의 불필요한 빈 줄 한 줄도 정리했다.

### 검증과 반영

| 명령 또는 확인 | 결과 |
| --- | --- |
| `npm run typecheck` | shared, API와 web 통과 |
| `npm run test --workspace apps/api -- --runTestsByPath test/request-body-limits.spec.ts test/request-protection.spec.ts test/request-validation.spec.ts test/admin-auth.spec.ts test/admin-batch-validation.spec.ts` | 5개 suite, 161개 테스트 통과. 신규 본문 한도 27개와 기존 요청 보호, 입력 오류 및 인증 회귀 포함 |
| Docker API 빌드 및 `up -d --no-deps --no-build --wait --wait-timeout 90 api` | 새 API 이미지 반영 통과. 웹과 DB의 전후 컨테이너 ID 동일, 세 서비스 healthy |
| 반영된 실제 API | 세 일괄 경로의 20,000바이트 요청은 본문 파서를 통과해 미등록 경로의 404 반환, 65,537바이트는 413. 로그인과 공개 검색은 16,385바이트에서 413. health와 정상 공개 POST 검색은 200 |
| `git diff --check` | 통과 |

T3-26의 현재 범위에서 세 경로 각각 16KiB 초과, 정확히 64KiB 및 1바이트 초과를 검사했다. UTF-8 한글 본문으로 문자 수가 아닌 바이트 수를 확인했고, Content-Length 없는 실제 HTTP chunked 전송에서도 같은 경계를 검증했다. 기존 공개 검색, 로그인, 로그아웃과 개별 승인 경로는 16KiB를 유지한다.

대문자 경로, 끝 슬래시와 query 조합이 정상 라우팅되는 것, 유사 접미사/하위 경로/이중 슬래시/인코딩한 리터럴 경로는 실제 라우터에서 404이고 16KiB 한도인 것을 확인했다. 같은 일괄 경로의 GET에도 기본 한도를 적용한다. gzip 거부, JSON 구문과 미디어 형식 오류, 빈 본문 표시 및 최대 길이 사유를 포함한 유효한 100건 거절 요청 수신도 통과했다.

최초 sandbox 실행은 로컬 포트의 EPERM으로 실패해 성공 근거에서 제외하고, 같은 테스트를 로컬 HTTP 실행 권한으로 다시 수행해 위 결과를 얻었다. 실제 사이트 확인 스크립트는 공개 목록의 실제 POST 경로로 맞춘 최종 실행 결과를 기록했다. 실제 사이트에서는 검수 쓰기와 수집을 실행하지 않았다.

로그는 `/tmp/mvp3-step9-` 접두사의 `typecheck.log`, `tests.log`, `build.log`, `up.log`와 `site-check.log`다. 웹/DB 보존 근거는 같은 접두사의 `preserve-before.txt`, `preserve-after.txt`다.

일괄 API는 아직 미등록이며 이번 단계는 요청을 받을 본문 파서 준비만 완료했다. 실제 컨트롤러와 Origin/인증을 결합한 검증은 Step 12에 남긴다. DB, Migration, 의존성, 환경 파일 및 SPEC 의미 변경은 없고 PLAN과 SUMMARY를 완료 상태로 갱신했다. 화면 변경이 없어 웹은 재생성하지 않았다. Step 10은 진행하지 않았으며 이번 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `request-protection.ts`의 일괄 경로 판정 → `main.ts`의 파서 순서와 한도 → `request-body-limits.spec.ts`의 실제 HTTP 경계 및 라우터 검증.

추천 커밋: `feat: 일괄 검수 요청 본문 한도를 64KiB로 적용`.


## 21. Step 10 개별 검수 서비스의 실행 결과 구분 (2026-11-17)

사용자 요청으로 Step 9를 `8df34b2` (`feat: 일괄 검수 요청 본문 한도를 64KiB로 적용`)로 커밋하고 Step 10만 진행했다. PLAN과 SPEC 4.2절, 6.6절을 기존 승인, 거절, Repository 잠금과 재시도 구현에 대조했고 설계 충돌은 없었다.

### 구현

- 기존 승인과 거절 공개 메서드의 마지막 인수에 선택적인 `{ batch: true }`를 추가했다. 이를 생략하는 개별 HTTP 요청은 기존 `READ COMMITTED` 트랜잭션과 HTTP 오류 및 재시도를 유지한다. 원본 → 후보 → 공개본 잠금과 두 해시 검사는 기존 Repository와 서비스 흐름을 그대로 사용한다.
- 두 서비스가 함께 쓰는 실행 함수는 같은 `policies/services/reviews/`의 `policy-review-transaction.ts`에 배치했다. 일괄 옵션에서만 전용 QueryRunner를 사용하고 `SET LOCAL lock_timeout='2s'`, `statement_timeout='5s'`를 적용한다. 연결 확보는 5초, SQL과 COMMIT 응답은 호출당 10초, ROLLBACK과 연결 반환 및 폐기는 작업당 5초다.
- `policies/types/policy-review-execution.types.ts`의 `ReviewExecutionError`는 실패 단계, `NOT_COMMITTED` 또는 `UNKNOWN`, 안전한 원인과 롤백 확인 여부를 전달한다. 기존 HTTP 예외와 DB 오류는 내부 cause에 보존해 후속 일괄 서비스가 허용한 코드만 선택할 수 있게 했다. 업무 쓰기 직전에 상태를 표시해 쓰기 전 실패와 쓰기 이후의 불확실성을 구분한다.
- ROLLBACK을 확인한 실패는 미반영으로 처리한다. COMMIT 응답 유실 뒤 ROLLBACK 성공은 미반영의 증거로 삼지 않는다. DB가 반환한 `40P01` 또는 `40001`이고 롤백까지 확인한 경우에만 새 트랜잭션으로 한 번 재시도한다.
- 시간 초과는 해당 실행의 후속 SQL과 COMMIT을 차단하고 소켓 종료와 풀에서 연결 제거를 시도한다. 늦게 확보한 연결도 폐기하며 늦은 성공 또는 실패는 확정된 결과를 바꾸지 않는다. 소켓 종료 시도 자체를 서버의 롤백 완료로 판정하지 않는다.
- COMMIT 성공 뒤 연결 반환 실패나 무응답은 성공을 유지한다. 실행 시간 초과와 정리 오류는 단계 및 안전한 원인만 기록하고, 로거 실패와 무관하게 정리를 계속한다.

연결 폐기는 현재 설치된 TypeORM 1.1.2의 `releasePostgresConnection(error)`와 pg 8.23.1의 `connection.stream.destroy()`를 좁은 내부 타입으로 사용한다. 오류를 전달한 풀 반환이 연결을 재사용하지 않고 QueryRunner 등록도 정리하는 실제 구현을 확인했다. 이 드라이버 내부 경로는 의존성 업그레이드 때 이번 연결 폐기 통합 테스트로 다시 확인해야 한다. 새 패키지나 모듈 의존성은 추가하지 않았다.

### 검증과 반영

| 명령 또는 확인 | 결과 |
| --- | --- |
| `npm run typecheck` | shared, API와 web 통과 |
| 아래 API 테스트 명령 | 7개 suite, 204개 테스트 통과. 신규 가상 시계 13개와 실제 DB 30개, 기존 개별 검수 회귀 161개 |
| Docker API 빌드 및 `up -d --no-deps --no-build --wait --wait-timeout 90 api` | 새 API 이미지 반영 통과. 기존 웹과 DB의 전후 컨테이너 ID 동일, 모두 healthy |
| 반영된 실제 사이트 | API health, 공개 POST 검색과 웹 `/policies` 모두 200 |
| `git diff --check` | 통과 |

```sh
npm run test --workspace apps/api -- --runTestsByPath \
  test/policy-review-transaction.spec.ts \
  test/policy-review-batch-execution.integration.spec.ts \
  test/policy-review-retry.integration.spec.ts \
  test/policy-review-approval.integration.spec.ts \
  test/policy-review-rejection.integration.spec.ts \
  test/policy-review-concurrency.integration.spec.ts \
  test/admin-review-actions.integration.spec.ts
```

위 명령은 자동 수집을 비활성화하고, 실제 DB와 분리한 일회용 PostgreSQL 17.11 및 테스트 스키마에 연결해 실행했다. Docker 명령에는 `docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml`을 사용했다.

- 가상 시계 테스트는 풀 확보 5초, SQL과 COMMIT 10초, ROLLBACK과 반환 및 폐기 5초의 경계를 검증했다. 늦은 연결 확보, 늦은 SQL 성공과 실패, COMMIT 성공 응답, 로거 오류와 반환 무응답에도 후속 실행과 결과 변경이 없는지 확인했다. 롤백을 확인하지 못한 교착 및 직렬화 실패는 재시도하지 않는다.
- 실제 DB 테스트는 승인과 거절 모두 SQL 설정의 적용과 종료 후 복원, 1회 재시도, 롤백 후 공개본과 PENDING 보존, 원본 잠금 경합 2초 취소와 긴 SQL의 5초 취소를 확인했다. `40P01`과 `40001`은 DB에서 해당 SQLSTATE를 발생시켜 검증했고, 실제 경쟁 회귀도 함께 실행했다.
- 실제 저장 후 응답만 지연시키는 테스트에서는 쓰기 이후 SQL과 COMMIT을 각각 10초 동안 보류했다. 결과는 UNKNOWN이며 늦은 응답으로 추가 SQL이나 COMMIT이 발생하지 않고 새 연결의 backend PID가 달라진다. 별도 연결에서 쓰기 중단 사례의 공개본 및 PENDING 보존, COMMIT 완료 사례의 최종 승인 또는 거절 상태를 각각 확인했다. 이는 실제 저장과 드라이버 응답 지연 주입의 결합 검증이며 네트워크 프록시 장애 검증은 아니다.
- 확정 후 반환 실패는 SUCCESS를 유지하고 해당 연결을 재사용하지 않는다. 기존 개별 HTTP 오류, UUID와 최신 조회수, 원자적 저장, 충돌과 잠금 순서 및 재시도 회귀도 통과했다.

테스트 스키마 잔여 0개 확인 후 일회용 DB 컨테이너를 제거했다. 로그는 `/tmp/mvp3-step10-` 접두사의 `typecheck.log`, `tests.log`, `build.log`, `up.log`와 `site-check.log`다. 웹과 DB 보존 근거는 같은 접두사의 `preserve-before.txt`, `preserve-after.txt`다. 실제 정책 데이터에 검수나 수집을 실행하지 않았다.

API 계약, DB 스키마, Migration, 의존성, 환경 파일과 SPEC 의미의 변경은 없다. PLAN과 SUMMARY를 완료 상태로 갱신했으며 화면 변경이 없어 웹은 재생성하지 않았다. 이번 단계의 남은 오류는 없다. Step 11의 후보별 일괄 처리와 안전한 결과 변환, Step 12의 HTTP 연결 및 후속 프록시 검증은 해당 단계에 남긴다. Step 10 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `policy-review-execution.types.ts`의 실행 옵션과 오류 정보 → 기존 승인과 거절 서비스의 선택 인수 및 쓰기 시작 표시 → `policy-review-transaction.ts`의 대기 상한과 반영 판정 → 두 신규 테스트의 응답 지연 및 실제 DB 검증.

추천 커밋: `feat: 일괄 검수 실행 제한과 반영 여부 판정 추가`.

### Step 10 가독성 리팩토링 (2026-11-18)

사용자의 코드 검토 후 요청에 따라 일반 함수 구조를 유지하며 실행 흐름의 표현을 정리했다.

- 콜백의 위치 인수 `(manager, beforeWrite)`를 `ReviewTransactionContext` 타입의 `{ manager, markWriteStarted }` 객체로 바꿨다. 실행 함수가 제공하는 값과 업무 함수가 받는 값의 이름을 맞췄으며 첫 저장 직전에 표시 함수를 호출하는 계약을 타입 주석에 기록했다. 기존 오류 타입에 사용자가 추가한 설명은 보존했다.
- 일괄 실행 안에서 `markWriteStarted`를 이름 있는 함수로 정의한 뒤 업무 콜백에 전달한다. 이 함수는 DB 저장 자체를 수행하지 않고 쓰기 시작과 WRITE 단계를 기록한다. 일반 개별 검수에는 기존과 같이 같은 트랜잭션의 manager와 아무 동작도 하지 않는 표시 함수를 전달한다.
- 미반영 판정을 쓰기 전 실패, COMMIT 전 실패와 롤백 확인, DB가 취소를 확정한 충돌과 롤백 확인의 세 분기로 풀었다. 나머지는 UNKNOWN을 유지한다. 일반/일괄 선택과 재시도 검사도 순서대로 읽을 수 있게 분리했다.
- 두 곳의 충돌 코드 검사를 `isRetryableConflict`로 통일하고 연결 확보, SQL 응답과 정리의 대기 시간을 역할별 상수로 정리했다. 전용 QueryRunner의 query를 감싸는 범위와 드라이버 내부 연결 제거 기능을 주석으로 설명했다.

핵심 읽는 순서: 승인 서비스의 `approve`가 작업 함수를 전달 → `runReviewTransaction`이 일반/일괄 실행 선택 → 일괄이면 `runBatchReviewOnce`가 연결과 트랜잭션 및 시간제한 준비 → `work({ manager, markWriteStarted })`가 승인 작업 실행 → 업무 함수가 조회와 검사 후 `markWriteStarted()` 및 저장 실행 → COMMIT 확인 → 연결 정리. 오류는 롤백 또는 연결 폐기 후 내부 오류로 전달하고, 바깥 함수가 허용된 충돌만 한 번 재시도한다.

검증은 위 Step 10과 같은 7개 suite를 일회용 PostgreSQL 17.11에서 재실행해 **204개 모두 통과**했다. `npm run typecheck`, Docker API 빌드와 `git diff --check`도 통과했다. API만 새 이미지로 반영하고 health, 공개 검색과 웹 `/policies`의 200 응답을 확인했으며, 웹과 DB의 컨테이너 ID 및 healthy 상태는 보존했다. 테스트 스키마 잔여 0개 확인 후 일회용 DB를 제거했다. 로그는 `/tmp/mvp3-step10-refactor-` 접두사의 `typecheck.log`, `tests.log`, `build.log`, `up.log`와 `site.log`다.

HTTP 계약, DB 스키마, 의존성과 SPEC 의미의 변경은 없다. 다음 Step은 진행하지 않았으며 Step 10과 이번 리팩토링 변경은 미커밋 상태다. 첫 저장 전 표시 함수 호출과 드라이버 내부 폐기 기능에 의존하는 기존 특성은 유지한다.


## 22. Step 11 후보별 일괄 처리 서비스 (2026-11-18)

사용자 요청으로 Step 10과 가독성 리팩토링을 `aca1d3c` (`feat: 일괄 검수 실행 제한과 반영 여부 판정 추가`)로 커밋하고 Step 11만 진행했다. 사용자 설명 주석을 보존했으며 커밋 검사에서 발견한 줄 끝 공백 한 곳을 정리했다. PLAN, SPEC 4.1~4.2절과 기존 공용 계약 및 Step 10 실행 오류 타입을 대조했고 충돌은 없었다.

### 구현

- `policies/services/reviews/policy-reviews-batch.service.ts`에 `PolicyReviewsBatchService`를 추가하고 PoliciesModule의 providers와 exports에 등록했다. 다른 모듈 책임이나 의존 패키지를 추가하지 않았다.
- `approve`와 `reject`가 기존 승인 또는 거절 공개 메서드를 `{ batch: true }`로 호출한다. 두 해시와 인증된 처리자, 거절의 공통 사유를 전달하고 기존 서비스가 잠금, 조건 검사, 저장과 트랜잭션을 담당한다.
- 공통 `run`의 `for...of` 안에서 각 호출을 await한다. 앞 후보의 확정과 연결 정리가 끝나야 다음 후보를 시작하며 각 결과를 같은 순서로 추가한다. 한 후보의 오류는 해당 항목에 담고 나머지 후보를 계속 처리한다. 전체를 묶는 트랜잭션이나 병렬 처리는 추가하지 않았다.
- 성공은 기존 `ReviewActionResponse`를 담는다. 실패 변환은 먼저 내부 `commitOutcome`을 확인한다. UNKNOWN은 원인이 HTTP 오류여도 `REVIEW_OUTCOME_UNKNOWN`으로 유지하고, 미반영이 확인되면 허용된 기존 409 세 코드, `REVIEW_NOT_FOUND`, 입력 오류와 일반 내부 오류를 구분한다. 허용되지 않은 충돌 코드와 내부 원문은 내보내지 않는다.
- 실행 정보 없이 발생한 예외는 반영 여부를 증명할 수 없어 UNKNOWN으로 보수적으로 분류한다. 오류 메시지는 고정 안내만 사용하고 SQL, 원본 예외와 거절 사유를 결과에 복사하지 않는다. 네 결과별 건수를 누적해 합계가 요청 건수와 일치하도록 조립한다.

공용 입력 스키마는 Step 8의 계약을 유지하고 이 서비스는 검증된 요청을 받는다. 전체 입력 검증, 인증과 Origin 및 HTTP 경로 연결은 Step 12에서 담당한다. 현재 서비스 자체는 HTTP 연결 종료 신호에 의존하지 않는다.

### 검증

- `npm run typecheck`: shared, API와 web 통과.
- `npm run test --workspace apps/api -- --runTestsByPath`에 아래 9개 파일을 전달해 **9개 suite, 240개 테스트 통과**. 일회용 PostgreSQL 17.11의 격리 스키마와 자동 수집 비활성화 설정을 사용했다.
  - 신규 `test/policy-reviews-batch.spec.ts` 28개, `test/policy-reviews-batch.integration.spec.ts` 8개.
  - 기존 `test/policy-review-transaction.spec.ts`, `test/policy-review-batch-execution.integration.spec.ts`, `test/policy-review-retry.integration.spec.ts`, `test/policy-review-approval.integration.spec.ts`, `test/policy-review-rejection.integration.spec.ts`, `test/policy-review-concurrency.integration.spec.ts`, `test/admin-review-actions.integration.spec.ts` 204개.
- 신규 단위 테스트에서 100건의 순서와 합계, 앞 후보 완료 전 다음 호출 차단, 처리자와 두 해시 및 옵션, 혼합 결과와 전체 실패, 409 코드 허용 목록 및 원문 차단을 승인과 거절 모두 검증했다. UNKNOWN에 HTTP 원인이 있어도 불명 판정을 유지하며, 반영 근거 없는 예외도 UNKNOWN으로 처리하고 다음 후보를 실행한다.
- 신규 실제 DB 테스트에서 공개 UUID와 조회수 보존, 공통 사유 trim 저장과 처리 이력, 동일 해시 재수집 시 후보 중복 방지를 확인했다. 정상, 이미 종료, 오래된 해시, 없는 후보와 저장 오류가 섞인 요청의 결과 순서와 부분 성공 및 롤백도 검증했다.
- COMMIT은 실제 수행한 뒤 응답 오류를 주입했다. 해당 항목은 DB에 반영돼도 UNKNOWN으로 남고 다음 후보는 성공한다. 실제 다른 연결의 원본 잠금은 2초 제한으로 취소돼 FAILED가 되고 뒤 후보는 성공한다. 응답 무응답 및 늦은 응답 차단은 Step 10 테스트를 함께 재실행했다.

로그는 `/tmp/mvp3-step11-` 접두사의 `typecheck.log`, `unit.log`, `tests.log`, `build.log`, `up.log`다. T3-19~21 및 T3-23~24의 서비스 범위를 검증했으며 실제 일괄 HTTP와 프록시 연결 종료 검증은 후속 단계에 남긴다.

### 로컬 반영과 완료 상태

`docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build api`는 통과했다. 최초 API 실행은 DB 호스트 이름 조회에 실패했고, 기존 web과 db가 작업 전부터 종료 상태였음을 확인했다. 기존 DB와 웹을 같은 컨테이너로 다시 시작하고 API를 재실행한 최종 확인에서는 세 서비스 모두 healthy이며 health, 공개 검색과 웹 `/policies`가 200이었다. 웹과 DB의 컨테이너 ID 및 기존 데이터를 보존했고 실제 검수나 수집 요청을 실행하지 않았다. 전후 근거와 최종 응답은 같은 로그 접두사의 `preserve-before.txt`, `preserve-after.txt`, `site.log`에 남겼다.

테스트 스키마 잔여 0개를 확인하고 일회용 DB를 제거했다. `git diff --check`도 통과했다. DB 스키마, Migration, HTTP 계약, 의존성과 환경 파일 및 SPEC 의미 변경은 없다. PLAN과 SUMMARY를 완료 상태로 갱신했다. 이번 범위의 남은 오류는 없으며 일괄 HTTP 및 상태 재조회 연결은 Step 12에 남긴다. Step 11 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `policy-reviews-batch.service.ts`의 approve/reject 진입점 → run의 순차 호출과 결과 집계 → failureResult의 안전한 오류 변환 → 기존 개별 승인/거절 서비스와 Step 10 실행 함수. 신규 단위 테스트에서 순서를, 통합 테스트에서 실제 DB 반영과 롤백을 확인할 수 있다.

추천 커밋: `feat: 후보별 일괄 검수 처리와 결과 집계 추가`.


## 23. Step 12 일괄 검수와 상태 재조회 API (2026-11-18)

사용자 요청으로 Step 11을 `4c1f213` (`feat: 후보별 일괄 검수 처리와 결과 집계 추가`)로 커밋하고 Step 12를 진행했다. PLAN, SPEC 4.3절과 7.1~7.3절 및 6.6절의 신규 상태 조회 대기 상한을 기존 컨트롤러, Guard와 공용 스키마에 대조했고 충돌은 없었다.

### 구현

- `AdminReviewsController`에 `POST /api/v1/admin/reviews/batch-approve`, `batch-reject`, `batch-status`를 추가했다. 정적 경로를 개별 `:id` 경로 앞에 배치했다. 기존 전역 관리자 Guard로 인증과 POST Origin을 검사하고 공용 Zod 스키마로 전체 본문을 검증한 뒤 서비스를 호출한다. 처리자는 인증된 관리자 식별자만 전달한다.
- 일괄 승인과 거절은 Step 11의 서비스를 호출하며 부분 실패와 전체 항목 실패도 항목별 결과 및 집계를 담은 200으로 반환한다. 입력 한 항목이라도 잘못되면 전체 400이고 업무 SELECT나 쓰기를 시작하지 않는다.
- `PolicyReviewRepository.findBatchStatus`는 스냅샷을 제외한 ID, 상태, 두 해시와 처리 정보를 한 번의 SELECT로 조회한다. `PolicyReviewsReadService.findBatchStatus`는 ID별 Map을 만든 뒤 요청 순서로 조립하고 없는 ID는 found=false, 조회 시각은 checkedAt으로 반환한다. 조회 오류는 전체 오류로 전달하며 빈 성공으로 바꾸지 않는다.
- 상태 조회에는 전용 QueryRunner를 사용해 연결 확보 5초, 조회 응답 30초, 연결 반환과 폐기 5초의 상한을 적용한다. 시간 초과와 조회 오류는 물리 소켓 종료 및 풀에서 연결 제거를 시도한다. 늦게 얻은 연결도 폐기하며 늦은 응답이나 오류가 종료된 결과를 바꾸지 못한다. 안전한 단계와 원인만 기록하고 로거 오류와 무관하게 정리를 계속한다.
- 기존 개별 API와 읽기 메서드는 유지했다. 상태 조회는 원래 일괄 요청의 성공 여부가 아닌 현재 DB 상태를 반환하며 PENDING을 미반영 확정으로 바꾸지 않는다. 정상 접수한 일괄 업무는 HTTP 연결이 끊겨도 다음 후보 처리를 계속한다.

### 검증

`npm run typecheck`로 shared, API와 web을 확인했고 아래 API 테스트를 격리 PostgreSQL 17.11 및 자동 수집 비활성화 환경에서 실행해 **15개 suite, 467개 테스트 모두 통과**했다.

```sh
npm run test --workspace apps/api -- --runTestsByPath \
  test/admin-batch-reviews.integration.spec.ts \
  test/policy-review-batch-status.spec.ts \
  test/policy-reviews-batch.spec.ts \
  test/policy-reviews-batch.integration.spec.ts \
  test/policy-review-transaction.spec.ts \
  test/policy-review-batch-execution.integration.spec.ts \
  test/policy-review-retry.integration.spec.ts \
  test/policy-review-approval.integration.spec.ts \
  test/policy-review-rejection.integration.spec.ts \
  test/policy-review-concurrency.integration.spec.ts \
  test/admin-review-actions.integration.spec.ts \
  test/admin-reviews.integration.spec.ts \
  test/request-body-limits.spec.ts \
  test/admin-batch-validation.spec.ts \
  test/request-protection.spec.ts
```

- 신규 실제 HTTP 65개는 실제 Nest 앱과 Guard, 본문 파서 및 DB를 사용한다. 세 경로의 인증 누락, 변조, 중복과 만료 및 Origin 거부, 0/101건, 중복 ID와 대소문자 중복, 추가 속성과 UUID 오류를 검증했다. 잘못된 단일 해시, 기준 해시 누락과 공통 사유 오류도 첫 후보 저장 전에 전체 거부됨을 확인했다.
- 신규 단위 6개는 가상 시계로 연결 확보 5초, 상태 조회 30초, 반환과 폐기 5초, 늦은 연결 확보와 SQL 성공 및 실패, 반환 오류와 무응답, 로거 실패에도 연결 정리를 검증했다.
- 세 실제 경로 모두 정확히 64KiB를 수신하고 1바이트 초과는 413, gzip 및 JSON 외 형식은 415, 깨진 JSON은 400이었다. Step 9의 Content-Length 없는 전송과 나머지 16KiB 경계도 기존 테스트를 재실행했다.
- 승인과 거절 각각 실제 100건을 처리하고 UUID 정규화, 처리자와 최대 길이 공통 사유를 확인했다. 정상, 충돌과 없는 후보를 섞은 요청 및 모두 업무 실패인 요청은 200과 정확한 집계를 반환했다. 세 경로는 관리자 120회 한도를 공유하며 429와 Retry-After를 반환한다.
- 상태 재조회는 실제 SQL 로그로 SELECT 한 번, 스냅샷 미조회와 DB 쓰기 0건을 확인했다. PENDING, APPROVED, REJECTED, SUPERSEDED와 없는 ID가 요청 순서로 반환되고 NULL과 ISO 시각 및 처리자, 사유를 보존한다. 없는 ID 100건도 같은 계약으로 조회한다.
- 실제 COMMIT 후 응답 오류를 주입한 일괄 항목은 UNKNOWN이고 다음 항목은 성공한다. 상태 재조회는 실제 승인 상태만 반환해 원래 요청의 SUCCESS와 구분한다. 첫 승인 호출을 제어해 처리 중 PENDING을 읽고 실제 HTTP 연결을 종료한 뒤에도 두 후보가 승인됨을 확인했다. 실제 Next.js 프록시를 통한 30초 전후 및 브라우저 인수는 PLAN Step 16에 남긴다.

로그는 `/tmp/mvp3-step12-` 접두사의 `typecheck.log`, `http.log`, `new-tests.log`, `tests.log`, `build.log`다. 신규 파일은 기존 API 통합 테스트와 같은 test 폴더에 배치했다.

### 로컬 반영과 완료 상태

Docker API 빌드 및 `up -d --no-deps --no-build --wait --wait-timeout 90 api`가 통과했다. 기존 웹과 DB의 컨테이너 ID 및 정상 실행 상태를 유지하고 실제 세 신규 경로의 미인증 요청이 401, health와 공개 검색 및 웹 `/policies`가 200임을 확인했다. 실제 사이트에 검수 쓰기나 수집을 실행하지 않았다. 같은 로그 접두사의 `up.log`, `site.log`, `preserve-before.txt`, `preserve-after.txt`에 근거를 보관했다.

테스트 스키마 잔여 0개를 확인하고 이번 일회용 DB를 제거했다. `git diff --check`가 통과했다. DB 스키마, Migration, 의존성과 환경 파일 및 SPEC 의미 변경은 없다. 이미 정의한 HTTP 계약을 구현하고 PLAN과 SUMMARY의 완료 상태를 맞췄다. 화면 변경이 없어 기존 웹 빌드를 유지했다. 이번 범위의 남은 오류는 없으며 Step 13의 체크박스 선택 UI는 진행하지 않았다. Step 12 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `admin-reviews.controller.ts`의 batch 세 경로와 입력 파이프 → 기존 `PolicyReviewsBatchService`의 실행 및 결과 → `policy-reviews-read.service.ts`의 findBatchStatus → `policy-review.repository.ts`의 단일 SELECT → 신규 HTTP 및 상태 조회 대기 테스트.

추천 커밋: `feat: 관리자 일괄 검수와 상태 재조회 API 연결`.


## 24. Step 13 현재 페이지의 체크박스 선택 (2026-11-18)

사용자 요청으로 Step 12와 상태 조회 코드의 주석 및 줄바꿈 정리를 `e353bff` (`feat: 관리자 일괄 검수와 상태 재조회 API 연결`)로 커밋하고 Step 13만 진행했다. PLAN과 SPEC 8.1절을 기존 검수 목록, 조건 저장 및 인증 재확인 구조에 대조했고 충돌은 없었다.

### 구현

- `apps/web/app/admin/reviews/page.tsx`의 현재 화면 메모리에 선택 ID 배열을 추가했다. 개별 행 체크박스와 현재 페이지 전체 선택, 일부 선택의 indeterminate 상태 및 항상 보이는 선택 건수를 구현했다. 전체 선택은 현재 응답의 items만 사용한다.
- 전체 선택과 선택 건수는 표 밖에 배치해 좁은 화면이나 0건 및 오류 화면에서도 안내를 유지한다. 로딩, 오류와 빈 결과에서는 0건을 표시하고 전체 선택을 비활성화한다. 행 체크박스는 정책 제목을 포함한 label을 제공하고 기본 체크박스의 키보드 Space 조작과 포커스 표시를 유지한다.
- 목록 조회를 시작하면 선택 ID를 비우므로 검색, 유형과 중요도, 정렬과 표시 개수, 페이지 이동 및 새로고침에 같은 초기화가 적용된다. 상세 링크 진입에서도 선택을 지우고 복귀나 브라우저 새로고침은 새 화면 상태로 시작한다. 탐색 조건을 저장하는 기존 sessionStorage 형식은 유지하며 선택값을 추가하지 않았다.
- `admin.css`에 선택 영역과 체크박스 스타일을 추가하고 선택 열을 포함한 기존 열 폭을 조정했다. 데스크톱은 표, 1000px 이하에서는 열 이름과 값의 세로 표시를 유지한다. 체크박스 라벨은 행 안에서 flex로 배치해 줄 기준선 여백이 행 높이를 늘리지 않도록 했다.
- 제품 파일은 기존 page와 CSS 두 곳에서 처리하고 별도의 선택 관리 클래스나 훅을 추가하지 않았다. 승인과 거절 확인 모달 및 실행 버튼은 Step 14 범위에 남긴다.

### 검증 준비와 확인 범위

- `npm run typecheck`: shared, API와 web 통과. 격리 API를 실행하기 위한 `npm run build --workspace apps/api`도 통과했다.
- `admin-reviews.browser.mjs`에 선택 전용 시나리오 14개를 추가했다. 기본/개별/전체 및 중간 상태, 키보드 Space, 100건과 뒤쪽 5건의 현재 페이지 범위, 검색과 필터 및 표시 개수와 페이지/재조회/초기화, 상세 링크와 뒤로 가기 및 새로고침, 저장소 분리, 빈 결과와 오류, 좁은 화면 및 인증 재확인과 실제 401을 검증한다. 기존 열 제목 기대값에는 선택 열을 추가했다.
- `admin-importance.live.mjs`에는 격리 실제 API 응답의 선택, 페이지 변경과 재조회 초기화 및 모바일 선택 시나리오를 추가했다. 기존 검수 목록, 상세, 접근성, 이력, 누락과 인증의 브라우저 회귀도 함께 실행한다.
- 최초 회귀에서 체크박스의 inline-flex 라벨이 만든 줄 기준선 여백으로 마지막 행 높이가 달라지는 실패를 확인했다. 라벨을 flex로 배치한 뒤 최종 로컬 웹의 일정한 행 높이, 모바일, 100건 및 인증 재확인 검증 4개가 통과했다. 최초 실패는 `/tmp/mvp3-step13-browser.log`, `browser-initial-regression.log`에 보관했다.

브라우저는 기존 Playwright 1.64.0과 Chromium을 재사용했다. 부족한 공유 라이브러리와 한국어 글꼴만 `/tmp/mvp3-step13-browser`에 풀어 실행 환경에 지정했으며 프로젝트 의존성과 시스템 패키지는 바꾸지 않았다. 격리 검증에는 일회용 PostgreSQL 17.11, 별도 스키마와 합성 관리자 계정, 별도 Next.js 프로덕션 빌드 및 실제 rewrites 프록시를 사용한다. 최종 로컬 웹의 추가 검증은 실제 로그인 후 합성 목록을 표시하는 읽기 전용 테스트이며 실제 검수나 수집은 실행하지 않았다.

### 최종 검증과 반영

- 관리자 브라우저 회귀 6개 파일의 163개 중 162개가 통과했고, 남은 접근성 사례는 충돌 안내와 로딩 안내 두 status를 동시에 찾는 기존 선택자의 모호함으로 실패했다. `admin-accessibility.browser.mjs`에서 기대하는 충돌 안내 문구로만 선택하도록 좁힌 뒤 해당 사례를 단독 재실행해 통과했다. 원래 요구한 초점 이동과 최신 후보 이동 검사는 유지했다.
- 최종 로컬 웹에서 검수 목록 파일의 **49개 전체가 별도 실행으로 통과**했다. 실제 API 연결의 **7개 시나리오도 통과**했다. 다른 관리자 회귀와 수정 후 개별 재검증을 합해 중복을 제외한 **170개 시나리오의 통과 근거**를 확보했다. 상위 실행 래퍼는 중복 집계하지 않았다.
- 전체 재실행 한 번은 종료 코드 143으로 중단됐다. 이후 실행은 의도한 필터와 달리 상위 회귀도 포함했고 위 선택자 오류로 래퍼가 실패했다. 이 두 래퍼 실행을 전체 성공으로 기록하지 않았으며 최종 목록 49개, 실제 API 7개 및 선택자 수정 후 1개 등의 개별 결과를 근거로 삼았다.
- `docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build web`와 웹만 재생성하는 `up -d --no-deps --no-build --wait --wait-timeout 90 web`가 통과했다. 행 높이 수정까지 반영했고 `http://localhost:3000/admin/reviews`에서 사용할 수 있다. 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 보존했다.
- 데스크톱과 모바일 화면을 직접 확인했고 가로 넘침, 일정한 행 높이와 체크박스의 보임 및 키보드 동작을 검증했다. 실제 정책 데이터에 검수 쓰기나 수집을 실행하지 않았다. 중단된 실행의 잔여 스키마와 임시 Next 프로젝트 및 합성 계정 파일도 정리하고 테스트 스키마 잔여 0개 확인 후 일회용 DB를 제거했다.

최종 실행 명령은 `apps/web`에서 `node --test test/admin-importance.live.mjs`, `node --test test/admin-reviews.browser.mjs`, `node --test --test-name-pattern='409로 대체된 후보' test/admin-accessibility.browser.mjs`를 사용했다. 실제 API 실행에는 격리 DATABASE_URL과 자동 수집 비활성화를 전달했고 브라우저에는 기존 Playwright 경로, 임시 공유 라이브러리 및 한국어 글꼴 설정을 지정했다. 로컬 검증의 로그인 파일은 환경변수로 경로만 전달하고 출력하지 않았다.

로그는 `/tmp/mvp3-step13-` 접두사의 `typecheck.log`, `api-build.log`, `browser.log`, `browser-initial-regression.log`, `browser-final.log`, `live-final.log`, `reviews-final.log`, `focus-final.log`, `deployed-selection.log`, `web-build.log`, `web-up.log`, `site.log`다. API와 DB 보존 근거는 같은 접두사의 `preserve-before.txt`, `preserve-after.txt`이며 실제 API 연결 화면은 `desktop.png`, `live-mobile.png`다.

API 계약, DB, Migration, 의존성, 환경 파일과 SPEC 의미의 변경은 없다. PLAN과 SUMMARY를 완료 상태로 맞췄으며 이번 범위의 남은 오류는 없다. Step 14의 확인 모달과 일괄 실행 UI는 진행하지 않았다. Step 13 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `reviews/page.tsx`의 selectedIds와 조회 시작 시 초기화 → 선택 건수 및 전체/일부 선택 계산 → 전체 선택과 행 체크박스 → 상세 링크의 선택 해제 → `admin.css`의 선택 열과 모바일 배치. 검증은 기존 목록 브라우저 테스트 마지막의 선택 시나리오와 실제 API 연결 시나리오를 참고한다.

추천 커밋: `feat: 검수 목록의 현재 페이지 체크박스 선택 추가`.


## 25. Step 14 승인과 거절 확인 및 결과 화면 (2026-11-18)

AGENT_RULES, PLAN Step 14, SPEC 4장, 7.3절과 8장의 공통 인증 및 8.2절, Step 13 완료 기록을 기존 목록, 인증과 일괄 API에 대조했다. 선행 기능은 구현돼 있었고 설계 충돌은 없었다. Step 14만 진행했으며 Git 커밋은 실행하지 않았다.

### 구현과 파일 배치

- 웹 `reviews/review-batch-actions.tsx`에 확인 모달, 제출과 마지막 결과 패널을 함께 배치했다. 검수 목록 소유의 컴포넌트이며 목록 조회와 탐색 상태는 기존 `page.tsx`에서 유지한다. 선택 승인과 선택 거절 버튼은 선택 건수와 같은 줄에 배치하고 좁은 화면에서는 줄바꿈한다. 버튼 여백을 조정해 기존 표의 시작 위치와 일정한 행 높이를 유지했다.
- 모달을 열 때 선택한 후보의 ID, 제목과 두 해시를 복사한다. 승인은 선택 건수와 공개 반영 영향을 안내하고, 거절은 공통 사유와 SPEC의 동일 해시 재수집 안내를 표시한다. 공용 Zod 스키마로 사유의 trim 후 1~1000자 및 전체 항목을 검증하고, 제목은 본문에서 제외한다. 목록 응답의 두 해시도 확인해 손상된 응답은 목록 오류로 표시한다.
- 기본 `dialog.showModal()`로 배경 접근을 막고, 열릴 때 승인 확정 또는 거절 사유로 초점을 이동한다. Tab과 Shift+Tab은 모달 안에서 순환한다. 취소와 Escape는 실행 버튼으로 초점을 반환한다. 제출 시 동기 ref로 연속 제출을 차단하고 폼과 취소를 잠그며 Escape도 막는다. 진행 중에는 대상 건수와 처리 안내를 제공한다.
- 기존 `batch-approve`와 `batch-reject`에 확인한 대상을 한 번 전송한다. 브라우저 대기는 30초이며 프록시 설정은 유지한다. 정상 응답은 요청 순서, 항목 수, 성공 상태와 집계 합계를 검증한다. 네 결과를 성공, 충돌, 실패와 확인 필요로 표시하고 후보별 제목, 안전한 코드별 안내와 상세 링크를 제공한다. 서버 오류 메시지 원문을 화면에 복사하지 않는다.
- 결과 패널을 목록 조회 상태와 분리해 목록 갱신, 필터 변경과 목록 오류에도 유지한다. 완료 후 선택만 비우고 현재 조건의 목록을 다시 읽으며 결과 제목으로 초점을 연결한다. 다음 실행은 갱신된 현재 목록에서 다시 선택하고 확인해야 한다. 사유와 결과 및 선택은 sessionStorage에 저장하지 않는다.
- 전체 4xx 거부는 모달 오류로 표시하고 429에서는 Retry-After 동안 확정을 막는다. 401이면 기존 공통 인증으로 보호 화면을 제거한다. 연결 오류, 5xx, 시간 초과나 손상된 결과는 미반영 실패로 단정하지 않고 확인 필요로 보존한다. POST를 자동 반복하지 않으며 상태 재조회 연결은 Step 15에 남긴다. 기존 인증 재확인은 컴포넌트를 유지하므로 진행 대상과 결과도 보존한다.

### 검증

- `npm run typecheck`: shared, API와 web 통과. 격리 API 실행을 위한 `npm run build --workspace apps/api`도 통과했다.
- 최종 격리 검증은 `apps/web`에서 `node --test --test-reporter=tap --test-name-pattern='Step 14' test/admin-importance.live.mjs`로 실행해 종료 코드 0을 확인했다. 내부 브라우저 **64개 모두 통과**했으며 신규 일괄 화면 15개와 기존 목록 49개다. 별도의 실제 승인과 거절 시나리오 2개도 모두 통과했다. 상위 실행 래퍼는 개별 시나리오 수에 중복 집계하지 않았다.
- 신규 브라우저 검증은 초점 이동과 순환, 취소, 공백과 1001자 거부 및 1000자 trim, 연속 제출과 처리 중 닫기 차단, 탭 복귀 중 대상 보존과 인증 오류 후 결과 유지, 혼합 결과와 안전한 사유, 목록 재조회와 오류 후 패널 유지, 새로운 후보와 해시로 재선택을 포함한다. 연결 오류, 500과 손상 응답, 가상 시계의 30초 경계, 전체 400/403/429 및 401의 메모리 제거, 합성 100건과 긴 제목의 좁은 화면도 검증했다.
- 실제 NestJS와 Next.js 프로덕션 프록시 및 일회용 PostgreSQL 17.11에서 승인 4건 중 성공 2건, 별도 요청이 먼저 처리한 충돌 1건과 삭제된 후보의 실패 1건을 확인했다. 요청 순서와 집계, 공개 해시와 조회수, 처리자 및 목록에서 사라진 뒤 결과 유지를 검증했다. 변경 후보 2건의 거절은 trim한 공통 사유와 처리자를 DB에서 확인하고 기존 공개 UUID와 전체 공개 내용을 보존했다.
- 기존 관리자 6개 브라우저 파일의 회귀도 실행했다. 163개 중 표의 시작 위치 검사 한 건이 실패했고 나머지 162개는 통과했다. 버튼 여백 수정 후 위 최종 목록 49개 전체가 통과해 해당 실패를 해소했다. 기존 실제 API 연결 7개도 통과했다. 신규 15개, 기존 163개와 실제 API 9개를 합해 중복을 제외한 **187개 시나리오의 통과 근거**를 확보했다. 전체 회귀 래퍼의 최초 실패를 전체 성공으로 기록하지 않았다.
- 최초 신규 검증의 오류 안내 두 사례는 Next.js 경로 안내 요소와 겹친 선택자를 모달 내부로 한정해 해결했다. 중간 웹 빌드 실행 하나는 종료 코드 143으로 끝나 성공 근거에서 제외했다. 최종 웹 빌드와 위 최종 격리 검증은 각각 종료 코드 0이다.

브라우저는 기존 Playwright 1.64.0, Chromium과 `/tmp/mvp3-step13-browser`의 공유 라이브러리 및 한국어 글꼴을 재사용했다. 프로젝트 의존성과 시스템 패키지를 추가하지 않았다. 격리 DB 주소, 자동 수집 비활성화와 브라우저 경로는 환경변수로 지정했다. 합성 계정과 임시 웹 프로젝트는 검증 후 제거했고 테스트 스키마 잔여 0개 확인 후 이번 일회용 DB도 제거했다. 실제 온통청년 호출은 실행하지 않았다.

### 로컬 반영과 완료 상태

`docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build web`와 `up -d --no-deps --no-build --wait --wait-timeout 90 web`가 통과했다. 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 보존했다. `http://localhost:3000/admin/reviews`에서 최신 화면을 사용할 수 있고 웹 `/policies`, 관리자 화면과 API health는 200이다.

최종 로컬 웹에서도 `node --test --test-reporter=tap test/admin-batch-reviews.browser.mjs`의 15개가 모두 통과했다. 로그인 정보는 로컬 파일 경로로만 전달하고 출력하지 않았다. 처리 API는 합성 응답으로 차단해 실제 정책의 검수 쓰기나 수집을 실행하지 않았다. 모바일 모달과 결과 화면도 직접 확인했다.

로그는 `/tmp/mvp3-step14-` 접두사의 `typecheck.log`, `api-build.log`, `verified.log`, `browser.log`, `deployed.log`, `web-build-final.log`, `web-up.log`, `site.log`와 `cleanup.log`다. 최초 실패 근거는 `browser-initial.log`, `browser-layout.log`, `live-initial.log`와 `live-final.log`에 남겼다. API와 DB 보존 근거는 `preserve-before.txt`, `preserve-after.txt`이며 최종 화면은 `mobile-modal.png`, `mobile-result.png`, `live-approve.png`와 `live-reject-mobile.png`다.

API 계약, DB 스키마와 Migration, 의존성, 환경 파일 및 SPEC 의미의 변경은 없다. PLAN과 SUMMARY를 Step 14 완료로 맞췄다. 응답 유실과 UNKNOWN의 자동 및 수동 batch-status 재조회는 Step 15, 실제 100건 처리의 프록시 30초 전후와 연결 종료 인수는 Step 16에 남긴다. 이번 범위의 남은 오류는 없으며 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `page.tsx`의 선택 대상과 onComplete → `review-batch-actions.tsx`의 open과 submit → 결과 검증과 결과 패널 → `admin.css`의 선택 영역, 모달과 결과 배치. 검증은 `admin-batch-reviews.browser.mjs`와 `admin-importance.live.mjs`의 Step 14 시나리오를 참고한다.

추천 커밋: `feat: 일괄 검수 확인 모달과 후보별 결과 화면 추가`.


## 26. 승인된 일괄 검수 결과 요약과 모달 개선 (2026-11-19)

사용자가 Step 14의 결과 표시를 “모든 결과는 페이지에 한 줄 요약, 결과 보기에서 전체 처리 목록을 모달로 확인”으로 통일하도록 승인했다. AGENT_RULES, PLAN Step 14, SPEC 8.2절과 기존 구현 및 25절 완료 기록을 확인한 뒤 이 화면 변경만 진행했다. 이전 절의 전체 결과 패널은 당시 구현 이력이며 현재 기준은 수정한 SPEC 8.2절이다.

### 구현과 문서

- 기존 `reviews/review-batch-actions.tsx`에서 페이지의 전체 결과 목록을 짧은 집계와 결과 보기 버튼으로 바꿨다. 성공, 충돌, 실패와 확인 필요 모두 같은 흐름을 사용한다. 처리 후 확인 모달을 닫고 요약에 초점을 연결하며 결과 모달은 자동으로 열지 않는다. 좁은 화면의 요약은 가로 넘침 없이 줄바꿈한다.
- 결과 보기에서 마지막 요청의 모든 후보를 요청 순서대로 표시한다. 제목, 결과, 안전한 사유와 상세 링크, 확인 필요 안내 및 처리 이력 링크를 모달 안에 유지한다. 기본 dialog를 사용하며 열릴 때 내부 초점 이동, Tab과 Shift+Tab 순환, 닫기와 Escape 시 결과 보기 버튼으로 초점 복귀를 구현했다. 확인과 결과 모달의 초점 순환 함수는 같은 파일에서 공유한다.
- 모달을 닫고 다시 열거나 목록을 재조회해도 마지막 요약과 내역을 보관한다. 탭 복귀의 인증 재확인 중 열린 결과 모달도 유지한다. 100건은 모달 내부에서 스크롤하고 긴 제목은 줄바꿈한다. 현재 페이지의 선택 초기화, 요청 검증, 30초 대기와 자동 POST 반복 방지는 유지한다.
- 제품 파일은 기존 컴포넌트, CSS와 목록의 주석을 수정했다. API와 DB 계약, 패키지, 모듈 구조와 환경 파일 변경은 없다. 승인된 표시 흐름을 PRD 3.4절, SPEC 8장의 공통 인증과 8.2절 및 T3-25, PLAN Step 14와 후속 인수의 상태 보존 표현에 반영했다. MVP3에는 SPEC_SUMMARY 파일이 없어 추가하지 않았다.

### 검증과 로컬 반영

- `npm run typecheck`: shared, API와 web 통과.
- `apps/web`에서 `node --test --test-reporter=tap --test-name-pattern='Step 14' test/admin-importance.live.mjs`를 일회용 PostgreSQL 17.11, 합성 계정과 별도 Next.js 프로덕션 프록시로 실행했다. 브라우저 **66개 전부 통과**했으며 결과 화면 17개와 기존 목록 49개다. 실제 승인과 거절 시나리오 **2개도 통과**했고 상위 실행은 종료 코드 0이다. 실행 래퍼는 중복 집계하지 않았다.
- 결과 화면은 자동 모달 열림 방지, 전체 성공 및 혼합 결과, 전체 실패와 확인 필요의 요약, 반복 열기와 닫기, Escape와 초점 복귀 및 순환, 상세 링크 이동, 목록 갱신과 조회 오류 뒤 내역 보존, 열린 모달의 인증 재확인 보존을 검증했다. 기존 사유 검증, 연속 제출 방지, 30초 경계, 4xx와 응답 유실, 100건과 좁은 화면도 통과했다. 실제 API 시나리오는 성공 2건, 충돌 1건과 없는 후보 1건의 집계 및 모달 결과, 거절의 공통 사유 저장과 공개본 보존을 확인했다.
- 최종 Docker 웹 빌드와 `up -d --no-deps --no-build --wait --wait-timeout 90 web`가 종료 코드 0이며 웹은 healthy다. 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 보존했다. `http://localhost:3000/admin/reviews`, `/policies`와 API health는 200이다.
- 로컬 반영 후 `node --test --test-reporter=tap test/admin-batch-reviews.browser.mjs`의 **17개도 모두 통과**했다. 실제 로그인과 합성 목록 및 처리 응답으로 검증해 실제 정책에 검수 쓰기나 수집을 실행하지 않았다. 데스크톱 요약과 모바일 요약 및 결과 모달 화면을 직접 확인했다.

기존 Playwright, Chromium과 임시 공유 라이브러리 및 한국어 글꼴을 재사용했다. 격리 테스트 스키마 잔여 0개를 확인하고 이번 일회용 DB, 합성 계정 파일과 임시 웹 프로젝트를 정리했다. `git diff --check`도 통과했다. 로그는 `/tmp/mvp3-result-modal-` 접두사의 `typecheck.log`, `live.log`, `deployed.log`, `build-final.log`, `up.log`, `site.log`, `before.txt`, `after.txt`, `schema-cleanup.log`와 `cleanup.log`다. 화면은 같은 접두사의 `summary.png`, `mobile-summary.png` 및 기존 `/tmp/mvp3-step14-mobile-result.png`를 확인한다.

이번 변경의 남은 오류는 없다. 상태 재조회는 Step 15, 실제 100건의 프록시 연결 종료 인수는 Step 16에 남겨 두었으며 두 Step은 진행하지 않았다. 기존 Step 14 작업을 포함한 변경은 미커밋 상태다.

핵심 코드 읽는 순서: `review-batch-actions.tsx`의 결과 요약 → showResult와 closeResult → 결과 모달과 공통 초점 순환 → `admin.css`의 요약과 결과 모달 배치.

추천 커밋: `feat: 일괄 검수 결과를 요약과 상세 모달로 표시`.


## 27. 일괄 검수 결과 가독성과 작업 버튼 개선 (2026-11-19)

사용자 요청으로 Step 14 결과 요약과 모달 집계의 시각적 구분 및 작업 버튼을 개선했다. AGENT_RULES와 기존 Step 14 범위, SPEC 8.2절 및 26절 기록에 따라 처리 방식과 결과 보관은 유지했다.

- `review-batch-actions.tsx`의 `BatchSummary`에서 전체 건수와 상태별 배지를 구분했다. 성공은 녹색, 충돌은 보라색, 실패는 빨간색, 확인 필요는 황색이며 명시적인 이름과 굵은 건수를 함께 표시한다. 모달의 항목 배지도 같은 색상 의미를 사용한다.
- 승인과 거절 버튼에 각각 체크와 취소 선 아이콘을 추가했다. 거절 및 거절 확정은 빨간색 계열로, 결과 보기는 남색 계열의 채운 버튼과 문서 아이콘으로 구분했다. SVG는 같은 파일의 작은 컴포넌트로 관리하고 접근성 이름은 기존 텍스트를 사용한다. 새 패키지는 추가하지 않았다.
- 기존 CSS에 배지와 버튼 스타일을 추가하고 SPEC 8.2절에 표시 기준을 반영했다. 결과 요약과 수동 결과 모달, 30초 대기, 입력 검증 및 API와 DB 계약은 유지한다.
- 페이지 안의 새로고침은 부모 목록의 조회 상태만 갱신한다. 마지막 처리 결과는 자식 `ReviewBatchActions`의 `result` state에 별도로 보관하고 컴포넌트를 유지하므로 요약이 남는다. 브라우저 F5나 화면 이동으로 페이지가 새로 만들어지면 메모리 결과는 초기화되며, 실제 검수 이력은 기존 DB 조회에서 확인한다. 결과 자체를 브라우저 저장소에 저장하는 기능을 추가하지 않았다.

검증: `npm run typecheck` 통과. 최종 웹 빌드와 웹만 재생성하는 Compose 실행이 종료 코드 0이며 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 보존했다. 웹 관리자 화면, 공개 목록과 API health는 200이다. `apps/web`에서 `node --test --test-reporter=tap --test-concurrency=1 test/admin-batch-reviews.browser.mjs test/admin-reviews.browser.mjs`를 실행해 67개 중 66개가 통과했다. 시간 초과 사례는 새 요약 배지도 포함한 선택자가 5개를 세어 실패했으며 후보별 결과 목록으로 범위를 한정했다. 이후 `node --test --test-reporter=tap test/admin-batch-reviews.browser.mjs`의 18개 전체가 통과해 기존 목록 49개와 합한 67개의 통과 근거를 확보했다. 초기 실패 실행을 전체 통과로 기록하지 않았다.

버튼의 SVG와 서로 다른 배경색, 흰색이 아닌 결과 보기 버튼 및 상태 배지 네 색상을 실제 브라우저에서 확인했다. 기존 키보드, 모달, 100건과 모바일 검증도 통과했고 데스크톱 및 좁은 화면을 직접 확인했다. 실제 로그인과 합성 검수 응답을 사용해 실제 정책의 검수 쓰기나 수집은 실행하지 않았다. `git diff --check` 통과. 로그는 `/tmp/mvp3-result-style-` 접두사의 `typecheck.log`, `build-final.log`, `up.log`, `browser.log`, `browser-final.log`, `before.txt`, `after.txt`와 `site.log`이며 화면은 `desktop.png`와 기존 `/tmp/mvp3-result-modal-mobile-summary.png`다.

핵심 코드 읽는 순서: `ReviewActionIcon`과 `BatchSummary` → 페이지와 모달의 사용 위치 → `admin.css`의 상태 배지와 작업 버튼. 남은 오류는 없으며 Step 15는 진행하지 않았다. 변경은 미커밋 상태다.

추천 커밋: `style: 일괄 검수 결과 가독성과 작업 버튼 구분 개선`.


## 28. 거절 버튼 채움과 처리 내역 상세의 새 탭 이동 (2026-11-19)

사용자 요청으로 목록과 일괄 확인 모달, 개별 상세 검수와 개별 확인 폼의 거절 버튼을 빨간색 배경과 흰 글자로 통일했다. 기존 공통 거절 스타일을 사용하고 hover에서는 더 어두운 빨간색을 표시한다. 처리 내역 모달의 후보별 상세 링크는 `target="_blank"`와 `rel="noopener noreferrer"`로 새 탭에서 열어 원래 목록과 열린 결과 모달을 유지한다. 새 탭 안내를 접근성 이름에도 포함했다. 표시와 링크 동작을 SPEC 8.2절에 반영했으며 API, DB, 의존성과 처리 규칙 변경은 없다.

검증: `npm run typecheck`, Docker 웹 빌드 및 웹만 재생성하는 Compose 실행 통과. 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 보존했다. `apps/web`에서 `node --test --test-reporter=tap --test-concurrency=1 --test-name-pattern='전체 FAILED|전체 UNKNOWN|작업 버튼|모바일 신규 거절' test/admin-batch-reviews.browser.mjs test/admin-review-detail.browser.mjs`의 4개가 모두 통과했다. 실제 CSS의 빨간 배경과 흰 글자, 개별 거절 처리 흐름, 새 탭의 상세 URL과 opener 차단 및 원래 목록과 모달 보존을 확인했다. 실제 로그인과 합성 검수 응답으로 검증해 실제 정책 검수나 수집은 실행하지 않았다. `git diff --check`도 통과했다.

로그는 `/tmp/mvp3-reject-fill-` 접두사의 `typecheck.log`, `build.log`, `up.log`, `browser.log`, `before.txt`와 `after.txt`다. `http://localhost:3000/admin/reviews`에서 최신 화면을 확인할 수 있다. 핵심 코드 읽는 순서는 CSS의 `.admin-batch-reject` → 개별 `review-actions.tsx`의 거절 클래스 → `review-batch-actions.tsx`의 결과 상세 링크다. 남은 오류는 없으며 기존 미커밋 변경을 보존했다. 다음 Step은 진행하지 않았다.

추천 커밋: `style: 거절 버튼 채움과 처리 내역 상세 새 탭 적용`.


## 29. Step 15 완료 — 응답 유실 후 결과 재확인 화면 (2026-11-19)

AGENT_RULES → PLAN Step 15 → SPEC 4.3절, 7.2~7.3절, 8.2절과 T3-24~25 → Step 14와 후속 화면 개선 기록 → 관련 소스를 확인했다. 기존 batch-status API와 공용 계약을 그대로 사용하며 이번 Step의 화면 처리만 구현했다.

### 구현과 파일 배치

- `apps/web/app/admin/reviews/review-batch-actions.tsx`에서 응답 유실, 5xx, 손상된 일괄 응답과 후보별 UNKNOWN을 재확인으로 연결했다. 성공, 충돌과 실패를 포함한 원래 응답과 집계는 유지하고 UNKNOWN 후보들의 현재 상태만 별도로 조회한다. 승인과 거절 POST를 자동으로 반복하는 경로는 없다.
- 같은 폴더의 새 `review-batch-status.tsx`에 상태 조회 훅과 재확인 표시를 배치했다. 검수 화면 소유의 조회와 관측값 처리이며 기존 확인 모달, 원래 요청 집계 및 제출은 `review-batch-actions.tsx`에 유지한다. CSS는 기존 `admin.css`에 추가했다.
- 자동 조회는 이전 읽기가 끝난 뒤 3초 간격으로 최대 20회다. 종료 상태를 확인한 후보는 자동 조회에서 빼고 PENDING, 없는 ID와 조회 실패는 미확정으로 남긴다. 상한 이후에는 수동으로 이어서 조회하며 수동 조회는 원래 UNKNOWN 후보 전체의 최신 상태를 확인한다. 수동 클릭으로 자동 조회 횟수를 초기화하지 않는다.
- 페이지 요약과 결과 모달에 조회 진행과 `상태 다시 조회`를 제공한다. 모달에는 현재 DB 상태를 “승인 상태 확인”, “거절 상태 확인”, “대체됨”, “아직 대기”, “조회 불가”로 표시한다. 조회 시각, 기존 처리자와 종료 시각, 거절 사유와 대체 사유를 함께 표시하고 다른 요청이 처리했을 수 있음을 안내한다. PENDING을 미반영이나 실패로 확정하지 않는다.
- 상태 응답의 ID 순서, 필수 필드, 해시와 시각을 검사한다. 실패한 읽기는 기존 관측값과 확인 시각을 보존하며 서버 오류 원문을 표시하지 않는다. 429는 초와 HTTP 날짜 형식의 Retry-After를 따르고 자동 조회와 수동 버튼을 함께 대기시킨다. 공통 규칙에 따라 권한과 입력 오류 또는 손상된 조회 응답은 자동 재시도를 중단하고 수동 확인으로 전환한다.
- 읽기 대기는 30초로 제한하고 동시 조회를 막는다. 새 처리 결과, 화면 이동과 인증 종료에서 타이머와 연결을 정리하고 이전 실행의 늦은 응답을 차단한다. 탭 복귀와 백그라운드 인증 재확인 중에는 진행 대상, 관측값과 열린 모달 및 초점을 유지한다. 상태 API의 401은 기존 공통 인증으로 연결해 보호 화면과 메모리, 목록 저장값을 제거한다.

### 검증

- `npm run typecheck`: shared, API와 web 통과. `npm run build --workspace apps/api`와 최종 Docker 웹 빌드도 종료 코드 0이다.
- `apps/web`에서 `node --test --test-reporter=tap --test-name-pattern='Step 15|Step 14 실제' test/admin-importance.live.mjs`를 일회용 PostgreSQL 17.11, 합성 관리자와 별도 Next.js 프로덕션 프록시로 실행했다. 최종 실행의 브라우저 **84개 모두 통과**했으며 일괄 화면 35개와 기존 목록 49개다. 실제 API와 DB 시나리오 **5개도 모두 통과**했다. 상위 실행 6개는 종료 코드 0이며 브라우저 실행 래퍼를 별도 시나리오로 중복 집계하지 않는다. 서로 다른 시나리오는 합계 **89개**다.
- 브라우저 검증은 응답 유실과 30초 대기 후 조회 전환, 원래 집계 보존, 다섯 관측 상태, 미확정 후보만 다음 조회, 자동 20회 종료와 수동 재확인, 중복 읽기 차단, 통신과 5xx 및 손상 응답 뒤 마지막 관측값 보존을 포함한다. 403과 잘못된 응답의 자동 중단, 두 Retry-After 형식, 상태 조회 무응답, 인증 401, 이전 실행의 늦은 응답, 탭 복귀 중 인증 오류 및 모달 보존, 안전한 텍스트와 모바일 100건의 긴 사유도 통과했다.
- 실제 API 검증은 승인과 거절을 각각 COMMIT한 뒤 브라우저 응답만 유실시켜 현재 DB 상태로 확인했다. 원래 결과는 확인 필요로 남고 처리 POST는 각각 한 번이었다. 실제 PENDING 조회 뒤 별도 요청이 거절한 상태와 사유도 원래 승인 요청의 성공으로 바꾸지 않았다. 기존 Step 14의 실제 혼합 결과 승인과 공통 사유 거절 검증도 통과했다.
- 최초 브라우저 실행은 83개 중 81개 통과, 2개 실패였다. 프로그램으로 클릭한 버튼이 초점을 옮긴다는 잘못된 기대값과 실제 조작 시간까지 진행되는 가상 시계의 30초 경계를 보정했다. 다음 실행은 84개 중 83개 통과, 1개 실패였으며 같은 원인의 3초 경계였다. 가상 시계를 공통 함수에서 멈추고 필요한 시간만 직접 진행하도록 수정했다. 그다음 실행 래퍼는 도중 SIGTERM(143)으로 종료되어 전체 성공 근거에서 제외했다. 종료 코드를 별도 파일에 보관한 최종 실행에서 위 84개와 실제 API 5개가 모두 통과했다.

Playwright 1.64.0 실행 모듈은 `/tmp/mvp3-step15-tools`에 준비하고 기존 Chromium, 임시 공유 라이브러리와 한국어 글꼴을 재사용했다. 프로젝트 의존성이나 시스템 패키지를 변경하지 않았다. 실제 온통청년 호출은 실행하지 않았다.

### 로컬 반영과 정리

`docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build web`와 `up -d --no-deps --no-build --wait --wait-timeout 90 web`가 통과했다. 기존 API와 DB의 컨테이너 ID 및 healthy 상태를 유지했고 웹도 healthy다. `http://localhost:3000/admin/reviews`에서 최신 화면을 확인할 수 있다.

로컬 반영 후 `apps/web`에서 `node --test --test-reporter=tap test/admin-batch-reviews.browser.mjs`의 **35개도 모두 통과**했다. 실제 로그인과 합성 목록, 처리 및 상태 응답을 사용해 개발 정책에 검수 쓰기나 수집을 실행하지 않았다. 데스크톱 관측 상태와 모바일 모달을 직접 확인했다. 최종 격리 실행의 합성 계정 파일, 임시 웹과 스키마를 정리했고 중단된 실행의 잔여 스키마 및 임시 웹도 제거했다. 테스트 스키마 잔여 0개 확인 후 이번 일회용 DB를 제거했다.

로그는 `/tmp/mvp3-step15-` 접두사의 `typecheck-final.log`, `api-build.log`, `verified-complete.log`, `verified-exit.txt`, `browser.log`, `deployed.log`, `web-build-final.log`, `web-up.log`, `before.txt`, `after.txt`, `schema-cleanup.log`, `cleanup.log`와 `site.log`다. 최초 실패와 중단 근거는 `live-initial.log`, `live-final.log`와 `verified.log`에 남겼다. 화면은 `observation.png`, `mobile.png`, `live-approve.png`와 `live-reject.png`다.

API 계약, DB 스키마와 Migration, 환경 파일 및 SPEC 의미의 변경은 없다. PLAN과 SUMMARY만 Step 15 완료로 맞췄다. 실제 100건의 프록시 30초 전후, 연결 종료 후 서버의 뒤 후보 처리 지속과 경쟁 인수는 계획대로 Step 16에 남긴다. 이번 Step의 남은 오류는 없으며 다음 Step은 진행하지 않았다.

핵심 코드 읽는 순서: `review-batch-status.tsx`의 응답 검사 → 조회와 타이머 및 종료 정리 → 관측값 표시 → `review-batch-actions.tsx`의 연결과 원래 집계 보존. 검증은 `admin-batch-reviews.browser.mjs`의 Step 15 시나리오와 `admin-importance.live.mjs`의 실제 응답 유실 및 다른 요청 처리 시나리오를 참고한다.

추천 커밋: `feat: 일괄 검수 응답 유실 후 상태 재확인 화면 추가`.


## 30. Step 16 완료 — 일괄 검수의 경쟁과 화면 인수 (2026-11-19)

AGENT_RULES → PLAN Step 16 → SPEC 4장, 6.6절, 7.3절, 8장과 T3-16~26 → Step 15 완료 기록 → 기존 검수, 수집 저장과 화면 및 테스트를 대조했다. 파일 배치는 ARCHITECTURE 6장을 확인했다. 설계 충돌이나 제품 코드 수정이 필요한 결함은 발견하지 못했으며 기존 테스트 두 파일을 보강했다.

### 실제 DB 경쟁

`apps/api/test/policy-review-concurrency.integration.spec.ts`에 34개 시나리오를 추가했다. 기존 18개와 합한 52개가 통과했다.

- 서로 다른 연결의 PID와 `pg_stat_activity`, `pg_blocking_pids`로 원본 행의 실제 잠금 대기를 확인한다. 첫 트랜잭션의 COMMIT 직전만 제어하며 실제 SQL과 저장은 기존 서비스를 사용한다. 원본 → 후보 → 공개본 잠금 순서, 확정 전의 기존 조회 결과와 연결 반환도 확인한다.
- 신규와 변경 후보 각각에서 일괄과 개별 승인, 승인과 거절, 두 일괄 요청의 선후관계를 바꿔 먼저 확정한 요청 하나만 성공함을 검증했다. 뒤 요청은 기존 409 또는 항목별 CONFLICT이며, 두 번째 일괄의 뒤 후보는 계속 성공한다. 공개 UUID, 처리자, 거절 사유와 종료 이력을 보존하고 중복 공개와 이력이 없다.
- 일괄 승인 또는 거절과 수집 저장을 양방향으로 경쟁시켰다. 같은 본문 수집은 최신 조회수 99를 보존하고, 새 본문 수집은 선행 여부에 맞춰 기존 후보를 대체하거나 확정된 공개본 기준의 새 후보를 만든다. 같은 원문 재수집과 종료 후보 재요청에도 이력이 추가되거나 바뀌지 않는다.

### 100건의 실제 프록시와 화면

`apps/web/test/admin-importance.live.mjs`의 기존 격리 서버 준비 코드를 재사용했다. 실제 NestJS API, 실제 소스와 설정으로 별도 빌드한 Next.js 프로덕션 프록시, Chromium과 PostgreSQL을 연결했다. 격리 스키마의 후보 UPDATE에만 `pg_sleep` 트리거를 잠시 추가해 후보당 0.26초 또는 0.36초를 기다리게 했다. 업무 결과와 프록시 응답은 대체하지 않았다. 이 수치는 지연 주입 인수 결과이며 일반 처리 성능 측정값이 아니다.

| 시나리오 | 관측 결과 |
| --- | --- |
| 화면에서 100건 승인, 후보당 0.26초 지연 | 서버 27.239초, 화면 응답 확인 27.296초. HTTP 200, 성공 100건과 요청 순서 일치 |
| 화면에서 100건 거절, 후보당 0.36초 지연 | API에서 본 연결 종료 29.599초, 첫 상태 조회 확인 32.681초, 서버 완료 37.048초. 첫 조회에는 REJECTED와 PENDING이 함께 있었고 이후 100건 모두 거절 상태 확인 |
| 클라이언트 대기를 45초로 둔 별도 HTTP 요청 | Next.js 프록시 자체가 30.010초에 연결 종료. 서버는 37.147초에 승인 100건 완료, 같은 프록시의 batch-status로 승인 상태 확인 |

화면의 30초 타이머는 API 도착 전부터 시작하므로 서버에서 측정한 연결 종료는 약 29.6초였다. 브라우저 취소와 프록시 자체 제한을 별도 검증했으며, 두 경우 모두 HTTP 연결 종료가 후보 처리의 취소 기한으로 작동하지 않았다.

- 실제 100건 화면에서 선택, 확인, 처리 중 중복 제출 차단과 탭 복귀의 인증 재확인을 검증했다. 진행 대상 100건과 같은 모달 DOM, 결과 요약과 열린 결과 모달을 유지했다. headless 브라우저에서는 별도 탭 이동에 더해 focus와 visibilitychange 이벤트를 명시적으로 전달했다.
- 거절 응답 유실 후 자동 조회가 모든 종료 상태를 확인해도 원래 집계는 성공 0건, 확인 필요 100건으로 유지했다. 마지막 후보의 저장, 처리자, 공통 사유와 공개 여부를 DB에서 대조했고 처리 POST는 한 번이었다. 목록 재조회 후에도 요약을 보존하고 선택은 0건으로 초기화했다.
- 기존 실제 API 혼합 결과 승인과 공통 사유 거절 2개도 재실행했다. 성공, 다른 요청의 처리로 인한 충돌과 없는 후보의 실패, 공개본 보존과 결과 내역 유지를 확인했다.
- 기존 Step 15의 브라우저 실행 항목을 Step 16에서도 재사용하도록 이름과 로그 위치를 맞췄다. 선택과 목록 49개, 일괄 확인과 결과 재조회 35개, 합계 84개가 모두 통과했다. 모의 실패 응답과 가상 시계로 검증한 20회 자동 조회, Retry-After, 인증 종료, 늦은 응답과 모바일 100건은 위 실제 지연 인수와 구분한다.

### 실행 명령과 결과

일회용 PostgreSQL 17.11의 `DATABASE_URL`, `POLICY_SCHEDULE_ENABLED=false`를 사용했다. 브라우저는 기존 `/tmp/mvp3-step15-tools`의 Playwright 1.64.0, Chromium 및 `/tmp/mvp3-step13-browser`의 라이브러리와 글꼴을 재사용했다.

```sh
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath \
  test/policy-review-concurrency.integration.spec.ts \
  test/admin-batch-reviews.integration.spec.ts \
  test/policy-review-batch-status.spec.ts \
  test/policy-reviews-batch.spec.ts \
  test/policy-reviews-batch.integration.spec.ts \
  test/policy-review-transaction.spec.ts \
  test/policy-review-batch-execution.integration.spec.ts \
  test/policy-review-retry.integration.spec.ts \
  test/policy-review-approval.integration.spec.ts \
  test/policy-review-rejection.integration.spec.ts \
  test/admin-review-actions.integration.spec.ts \
  test/request-body-limits.spec.ts \
  test/admin-batch-validation.spec.ts \
  test/request-protection.spec.ts

# apps/web에서 실행
node --test --test-reporter=tap \
  --test-name-pattern='Step 16 실제|Step 16 브라우저|Step 14 실제' test/admin-importance.live.mjs
node --test --test-reporter=tap \
  --test-name-pattern='Step 16 선택' test/admin-importance.live.mjs
```

타입 검사와 API 빌드 통과. API는 **14개 suite, 440개 테스트**, 실제 프록시 인수는 **5개**, 브라우저 회귀는 **84개** 모두 통과했으며 종료 코드 0이다. 브라우저 회귀를 호출하는 상위 테스트 1개는 별도 시나리오로 중복 집계하지 않았다. T3-16~26의 선택, 확인, 입력 선검증, 승인과 거절, 부분 성공, 실제 경쟁, SQL 제한과 오류 구분, 응답 유실과 상태 조회, 인증과 본문 한도까지 근거를 확보했다. DB 오류 코드 40P01과 40001의 재시도 검증은 기존 SQLSTATE 주입 테스트이며 실제 교착 발생을 측정한 결과로 간주하지 않는다.

최초 API 실행은 샌드박스의 로컬 접속 EPERM으로 준비 단계에서 실패했다. 접속 가능한 실행에서는 새 경쟁 18개가 테스트 자료의 잘못된 조회 속성 때문에 실패했다. 후보의 제목을 직접 조회하던 부분을 원본의 externalId → sourcePolicyId 조회로 수정했고 최종 440개 실행에서 모두 통과했다. 초기 실패를 최종 통과로 합산하지 않았다.

### 정리와 완료 상태

지연 트리거, 합성 계정 파일, 임시 웹 프로젝트와 테스트 스키마는 실행 종료 시 정리했다. 격리 DB의 테스트 스키마 잔여 0개 확인 후 이번 일회용 DB를 제거했다. `git diff --check` 통과. 기존 web, API와 DB의 컨테이너 ID 및 healthy 상태가 전후 일치하며 관리자 화면, 공개 목록과 API health는 HTTP 200이다.

변경 파일은 두 테스트와 PLAN, SUMMARY다. 제품 코드, 화면, API 계약, DB 스키마와 Migration, 패키지와 환경 파일 변경은 없다. 화면 변경이 없어 기존 웹 컨테이너를 유지했으며 `http://localhost:3000/admin/reviews`에서 사용할 수 있다. 실제 온통청년 호출은 실행하지 않았다. Step 16의 미해결 실패나 필수 미실행은 없고, 전체 MVP3 최종 판정은 계획된 후속 Step에서 수행한다. Step 17은 진행하지 않았다.

로그는 `/tmp/mvp3-step16-` 접두사의 `typecheck.log`, `api-build.log`, `api-tests.log`, `live.log`, `browser-suite.log`, `browser.log`, `before.txt`, `after.txt`, `site.log`, `schema-cleanup.log`와 `cleanup.log`다. 초기 실패는 `concurrency.log`와 `concurrency-live.log`에 남겼다. 화면은 `approve.png`와 `reject.png`이며, 기존 실제 혼합 승인과 모바일 거절 화면도 해당 테스트의 기존 경로에 갱신했다.

핵심 코드 읽는 순서: 동시성 테스트의 `execute`와 `compete` → Step 16 검수 및 수집 경쟁 시나리오 → 웹 인수의 `withSlowBatch`와 `returnToBatchTab` → 100건 화면과 독립 프록시 제한 시나리오.

추천 커밋: `test: 일괄 검수 경쟁과 100건 프록시 인수 검증`.

## 31. Step 17 완료 — 수집 조회와 접수 공용 계약 (2026-11-19)

AGENT_RULES → PLAN Step 17 → SPEC 5.1~5.2절, 6.1절, 7.1~7.3절과 T3-29~30, T3-43, T3-45, T3-48의 계약 범위 → Step 16 완료 기록 → shared와 기존 수집 로그 및 입력 검증 코드를 확인했다. PLAN, SPEC와 코드 사이에 이번 Step을 막는 충돌은 없었다.

- `packages/shared/src/admin-ingestion.ts`에 실행 상태, DB 반영 결과, 확정 건수, 안전한 실패 정보, 실행 요약과 접수, 목록, 현재 상태의 요청 및 응답 타입을 두었다. 실행 ID와 웹 요청 ID는 구분하며, 기존 공통 `Pagination`을 재사용한다.
- `admin-ingestion.schema.ts`에서 접수 및 경로 UUID, 선택적 requestId, 엄격한 목록 query를 검사한다. 목록은 기본 1페이지와 20건, 20/50/100건만 허용하고 `(page - 1) × limit`이 안전한 정수 범위를 벗어나면 거부한다. 문자열 이외 query, 배열, 추가 키도 거부한다.
- 응답 스키마는 상태와 DB 반영 여부를 별도로 검사한다. COMMITTED일 때 확정 집계와 collectedAt이 함께 있어야 하며, 미확정 또는 미반영에는 둘 다 NULL이다. SUCCESS는 반영 완료와 빈 실패 목록, FAILED와 INTERRUPTED는 안전한 실패 정보를 요구한다. WEB 요청 ID와 관리자 정보, 상태별 시작 및 종료 시각과 마지막 정상 실행의 SUCCESS 여부도 검사한다. 실패 정보에는 위치, 서버가 정한 대문자 코드, 제한된 숫자와 검증된 SQLSTATE만 허용하고 원본 오류 문장, 정책 ID와 필드 목록은 거부한다.
- `index.ts`에서 새 계약을 내보냈다. `apps/api/test/admin-ingestion-contract.spec.ts`는 접수 재조회 입력, 빈 목록, 혼합 실행 방식, 잠금 정보 없는 상태, DB 반영 후 실패와 중단, NULL 집계 및 오류 필드 거부를 검증한다.

검증: `npm run typecheck` 통과, `npm run test --workspace apps/api -- --runTestsByPath test/admin-ingestion-contract.spec.ts test/admin-validation.spec.ts`에서 2개 suite와 283개 테스트 통과, `git diff --check` 통과. 첫 테스트 실행에서는 선택 query의 `undefined`를 누락과 다르게 기대한 테스트 한 건이 실패해 기대값을 바로잡고 재실행했다. API 호출, DB 저장과 실제 온통청년 호출은 이번 계약 Step의 범위가 아니다.

API 응답 형식, DB 스키마, Migration, 웹 화면과 패키지 변경은 없다. 타입과 스키마는 다음 구현 Step에서 서비스 및 컨트롤러에 연결한다. 새 파일은 ARCHITECTURE 6장의 공용 계약 위치와 API 테스트 위치에 배치했다. 미해결 실패는 없다.

핵심 코드 읽는 순서: `admin-ingestion.ts`의 실행 및 응답 타입 → `admin-ingestion.schema.ts`의 입력과 실행 상세 검증 → `admin-ingestion-contract.spec.ts`의 경계 사례.

추천 커밋: `feat: 수집 실행 조회와 접수 공용 계약 정의`.

## 32. Step 18 완료 — 수집 실행 테이블과 엔티티 (2026-11-19)

Step 17을 `f9dcc46`(`feat: 수집 실행 조회와 접수 공용 계약 정의`)으로 커밋한 뒤 AGENT_RULES → PLAN Step 18 → SPEC 5장과 T3-27 → Step 17 완료 기록 → 기존 Migration, 엔티티, DB와 로그 배치를 확인했다. 새 테이블은 Ingestion 소유로 두고 기존 정책, 검수와 지역 테이블은 수정하지 않았다.

- `ingestion/entities/ingestion-run.entity.ts`에 실행 ID, 출처, 실행 방식, 웹 요청 ID, 상태, 단계, DB 반영 여부, 확정 집계, 안전한 실패 정보, 잠금 세션 PID와 시각을 정의했다. 상태별 시작 및 종료 시각과 결과 NULL 규칙을 CHECK 메타데이터에 반영했다.
- `1795114800000-create-ingestion-runs.ts`는 한 트랜잭션에서 `ingestion_runs`와 요청 ID 유일성, 출처당 활성 실행 유일성, 목록 및 마지막 정상 실행 인덱스를 만든다. JSONB의 필수 키, 추가 키, 정수 범위와 실패 항목을 검사하는 두 스키마 내부 함수를 CHECK에 연결했다. 실행 이력을 지우는 역이관은 차단한다.
- 격리 PostgreSQL의 기존 Migration 3개와 합성 원본, 검수 및 지역 자료 위에 새 Migration을 적용했다. 기존 행의 전체 체크섬이 전후 일치했고, 같은 requestId와 활성 출처, 결과 JSON 누락과 범위 초과, 잘못된 시각, 원본 오류 필드가 거부됐다. 기존 관리자 CLI의 Migration 개수 검사와 과거 백업 복원 스크립트의 기대값을 4개로 맞췄다.

개발 DB 적용 전 실행 중인 쿼리와 Advisory Lock은 각 0개였다. DB와 API 수집 로그를 `backups/mvp3-step18-20261119-121231/`에 백업했다. DB dump는 SHA-256을 기록했다. `npm run migration:run --workspace apps/api`로 새 Migration 1개를 적용했고 `ingestion_runs`는 0건이다. 기존 테이블의 전후 건수와 체크섬은 모두 동일하다: 공개 정책 3,391건, 원본 3,963건, 검수 1,056건, 지역 537건. 기존 API와 웹 컨테이너는 유지했다.

검증: `npm run typecheck`, `npm run build --workspace apps/api`, 격리 DB의 `ingestion-run-migration.integration.spec.ts`, `admin-cli.integration.spec.ts`, `database.spec.ts` 총 3개 suite와 5개 테스트, `git diff --check` 통과. 첫 격리 실행에서는 JSONB 연산자 우선순위 때문에 두 사례가 실패했다. 괄호를 추가한 뒤 재실행해 통과했고, 개발 DB에는 수정한 Migration만 적용했다. 과거 백업 복원 전체 스크립트는 이번 Step에서 실행하지 않았으며 기대 Migration 개수와 빈 실행 테이블 검사만 갱신했다.

DB 스키마에는 새 테이블과 CHECK용 함수 두 개가 추가됐다. API 계약, 화면과 패키지는 변경하지 않았다. 실행 행을 생성하고 조회하는 저장소와 서비스는 Step 19 이후에 연결한다. 미해결 실패는 없다.

핵심 코드 읽는 순서: `ingestion-run.entity.ts`의 컬럼과 제약 → `1795114800000-create-ingestion-runs.ts`의 JSON 검사 함수, 테이블과 인덱스 → `ingestion-run-migration.integration.spec.ts`의 격리 DB 사례.

추천 커밋: `feat: 수집 실행 요약 테이블과 제약 추가`.

사용자 검수에서 엔티티와 Migration의 제약식이 한 줄에 몰려 읽기 어렵다는 지적을 받았다. 기존 엔티티처럼 컬럼별 데코레이터와 속성을 분리하고, 상태, 웹 요청, 시각 및 반영 결과의 CHECK를 조건별로 줄바꿈했다. Migration도 같은 제약식을 의미 단위로 줄바꿈했다. 이미 개발 DB에 적용된 Migration의 SQL 의미와 스키마는 바꾸지 않았다. API 타입 검사와 격리 DB Migration 테스트를 다시 실행했다.

추가 검수에서 이름만 표시하던 부분 인덱스 데코레이터에 대상 컬럼과 조건을 명시했다. TypeORM 1.1.2에서는 `synchronize: false`를 가진 인덱스가 엔티티 메타데이터에 컬럼을 남기지 않아 이를 제거했다. DB 자동 스키마 동기화는 DataSource에서 비활성화돼 있으며, 실제 인덱스의 정렬 방향과 생성은 Migration SQL이 담당한다. `trigger`의 기존 인라인 공용 타입을 `IngestionRunTrigger`로 이름 붙여 API 응답과 엔티티가 공유한다. 엔티티의 모든 컬럼 위에는 용도를 설명하는 짧은 한국어 주석을 달았다. 격리 DB에서 엔티티 메타데이터의 인덱스 대상 컬럼과 실제 인덱스의 조건 및 정렬을 함께 대조한다.

## 33. Step 19 완료 — 실행 기록 저장소 (2026-11-19)

AGENT_RULES → PLAN Step 19 → SPEC 5.2절과 6.1절 → Step 18 완료 기록 → 엔티티, Migration, 기존 저장소 및 수집 흐름을 확인했다. PLAN, SPEC와 실제 코드 사이에 이번 Step을 막는 충돌은 없었다.

- `IngestionRunRepository`에 접수, ID와 웹 requestId 조회, 활성 행의 소유 세션 대조를 구현했다. 잠금 소유 정보의 `backend_start`는 PostgreSQL 원본 텍스트를 받아 마이크로초 정밀도를 유지한다.
- ACCEPTED→RUNNING, 진행 단계, DB 결과 확인 중, 확인된 롤백, 트랜잭션 안의 확정 결과, SUCCESS, FAILED와 INTERRUPTED 기록을 각각 허용된 이전 상태와 실행 ID 및 소유 세션 조건으로 갱신한다. PostgreSQL이 돌려준 갱신 건수가 정확히 1이 아니면 상태 충돌 오류를 던진다. 종료된 행은 늦은 단계 갱신, 실패 및 중단 기록으로 되돌릴 수 없다.
- 확정 결과는 진행 중인 트랜잭션에서만 기록한다. 실패 정보는 공용 안전 스키마로 검사해 원문 메시지와 추가 필드를 거부한다. FAILED와 INTERRUPTED는 이미 확정된 DB 결과와 집계를 보존한다. 저장소를 IngestionModule에 등록했다.
- 격리 PostgreSQL 통합 테스트는 동일 requestId와 활성 출처 중복, 다른 소유 세션, 늦은 상태 갱신, 트랜잭션 롤백, 확정 후 실패와 안전하지 않은 오류 정보를 검증한다.

검증: `npm run typecheck`와 `npm run build --workspace apps/api` 통과, 저장소 및 Migration 통합 테스트 2개 suite와 7개 테스트 통과. 소유 시각 정밀도 보정 후 저장소 통합 테스트 4개를 다시 실행해 통과했다. `git diff --check` 통과. 처음 DB 테스트는 샌드박스의 로컬 접속 차단으로 실행되지 않아 로컬 DB 접근 권한으로 다시 실행했다. 첫 접근 가능 실행에서는 TypeORM의 PostgreSQL `UPDATE ... RETURNING` 결과가 행 목록과 갱신 건수의 쌍임을 확인해 건수 판정을 고쳤다. 격리 테스트 DB만 생성하고 삭제했으며 개발 DB 자료는 변경하지 않았다.

API 계약, DB 스키마, Migration, 화면과 패키지 변경은 없다. 잠금 연결에서 소유 정보를 얻고 저장소를 실제 수집에 연결하는 작업은 후속 Step에 남아 있다. T3-29, T3-42와 T3-45의 저장소 관련 조건만 이번 Step에서 확인했으며 전체 흐름은 계획된 후속 Step에서 검증한다. 미해결 실패는 없다.

핵심 코드 읽는 순서: `ingestion-run.repository.ts`의 접수와 조건부 갱신 → `ingestion-run-repository.integration.spec.ts`의 실제 DB 사례 → `ingestion.module.ts`의 등록.

추천 커밋: `feat: 수집 실행 기록 저장소와 조건부 갱신 추가`.

사용자 검수 후 저장소의 직접 SQL 사용을 다시 판단했다. 실행 ID, 소유 세션, 허용된 이전 상태와 갱신 건수 검사라는 안전 조건은 유지하면서 접수와 모든 상태 갱신을 TypeORM QueryBuilder로 옮겼다. 접수는 `INSERT ... RETURNING`의 생성된 엔티티를 바로 반환해 추가 조회를 없앴고, 상태 갱신은 공통 조건을 한곳에서 조립한 뒤 `affected === 1`을 확인한다. DB 시계, JSONB 저장, 트랜잭션 경계와 오류 정보 검증은 그대로다. PostgreSQL 세션 시작 시각은 원본 텍스트 매개변수로 전달해 마이크로초 정밀도를 보존한다. 직접 SQL이 QueryBuilder보다 빠르다는 전제는 두지 않았으며 이번 변경은 코드의 일관성과 조건 검토를 쉽게 하려는 정리다. 격리 DB에서 접수 반환값과 기존 상태 전이 및 롤백 사례를 다시 검증했다.

## 34. Step 20 완료 — 수집 저장과 반영 증거 연결점 (2026-11-22)

Step 19를 `5643abd`(`feat: 수집 실행 기록 저장소와 조건부 갱신 추가`)로 커밋했다. 기존 미추적 `.vscode/`는 포함하지 않았다. AGENT_RULES → PLAN Step 20 → SPEC 6.3절과 T3-33~34, T3-36 → Step 19 완료 기록 → 정책 저장 서비스, 수집 호출부와 기존 저장 통합 테스트를 확인했다. 현재 Step을 막는 문서와 코드의 충돌은 없었다.

- `PolicyCollectionWriteService.saveCollection`의 기존 `onAttempt` 뒤에 선택적 `beforeCommit(manager, result)` 인자를 추가했다. 원본, 검수 후보와 공개 조회수 저장이 끝난 뒤 확정 예정 집계를 만들고 같은 트랜잭션 관리자로 콜백을 호출한 다음 COMMIT한다. 콜백 오류는 기존 취소 경로에서 전체 저장을 롤백한다.
- 저장 재시도마다 `saveTransaction`에 동일한 콜백을 전달한다. 기존의 `40P01`, `40001` 한 번 재시도와 COMMIT 결과 불명 처리 기준은 유지했다. 인자를 전달하지 않는 기존 수집과 테스트 호출도 그대로 동작한다. Policies는 콜백 타입만 정의하고 Ingestion을 참조하지 않는다.
- 격리 테스트 스키마의 증거 테이블로 같은 관리자의 미확정 정책과 검수 자료 관찰, 정책과 증거의 동시 확정, 콜백 오류 시 원본, 검수, 공개 조회수와 증거의 전체 롤백, 두 충돌 코드의 재시도에서 성공 시도만 확정되는 동작을 검증했다.

검증: `npm run typecheck`, `npm run build --workspace apps/api`, `git diff --check` 통과. 격리 PostgreSQL의 저장, 재시도 및 기존 호출 테스트 3개 suite와 59개 테스트가 통과했다. 최초 실행은 로컬 DB 컨테이너가 중지돼 연결 실패였고 기존 `db` 컨테이너를 시작한 뒤 재실행했다.

API 계약, DB 스키마, Migration, 화면과 패키지 변경은 없다. 개발 DB 자료와 실제 온통청년 수집은 변경하거나 실행하지 않았다. 수집 실행 기록을 이 콜백에 실제로 연결하는 작업은 Step 24 범위다. 미해결 실패는 없다.

핵심 코드 읽는 순서: `policy-collection-write.service.ts`의 선택적 콜백과 저장 트랜잭션 → `policy-collection-write.integration.spec.ts`의 확정, 롤백 및 재시도 사례.

추천 커밋: `feat: 수집 저장 트랜잭션에 실행 증거 연결점 추가`.


## 35. Step 21 완료 — 잠금 소유 정보와 종료 연결점 (2026-11-22)

AGENT_RULES → PLAN Step 21 → SPEC 6.2, 6.4, 6.6절과 T3-31~32, T3-37, T3-41 → Step 19~20 완료 기록 → 잠금, 수집, 저장소와 기존 대기 제한 구현을 확인했다. 승인된 범위를 바꿀 충돌은 없었으며, 기존 Step 20 미커밋 변경과 `.vscode/`를 보존했다.

- `IngestionLockService.getOwner`는 현재 DB, 고정 Advisory Lock 키와 실제 소유 세션을 대조해 PID와 `backend_start::text`를 반환한다. 시각을 Date로 바꾸지 않아 마이크로초를 보존한다. 선택적 `onAcquired`는 소유 정보를 확인한 뒤 같은 QueryRunner로 접수를 확정할 연결점이며, 실패하면 수집 작업을 시작하지 않는다.
- 선택적 `finish(cleanup, errors)`는 별도 실행 행 잠금을 유지하면서 원래 연결의 정리를 기다리고 누적 오류로 종료 기록을 남길 연결점이다. 종료 콜백 실패 또는 cleanup 호출 누락에도 정리를 실행하고, 여러 번 호출한 정리는 같은 Promise를 기다린다. 미완료 트랜잭션의 롤백과 불량 연결 폐기는 종료 콜백 전에 처리한다. 종료 기록용 트랜잭션과 자체 20초 상한은 Step 22에서 연결한다.
- 연결 확보는 5초, 같은 연결의 DB 응답은 호출당 30초, 롤백과 잠금 해제 및 반환 또는 폐기는 작업당 5초로 제한했다. 전체 수집 시간에는 이 제한을 적용하지 않는다. 시간 초과는 안전한 `OPERATION_TIMEOUT`과 발생 단계로 전달하며, 이후 SQL과 COMMIT 및 정상 풀 반환을 막고 소켓 종료와 오류를 지정한 풀 제거를 시도한다. 늦은 연결도 폐기하고, 늦은 응답과 오류를 회수한다. 반환 이후 발생한 늦은 연결의 정리 실패는 안전한 코드로 별도 기록한다.
- 기존 콜백 없는 호출의 성공, 중복 결과와 CLI 종료 코드 0/1/2를 유지했다. 기존 수집 테스트의 불량 연결 기대값은 정상 반환에서 폐기로 맞추고, COMMIT 결과 불명과 확정 결과 보존은 계속 검증한다. 새 파일, 패키지, 공개 API, DB 스키마, Migration과 화면 변경은 없다. PLAN과 SUMMARY 머리말의 완료 범위를 실제 상태에 맞췄다.

검증 명령과 결과:

- `npm run typecheck`, `npm run build --workspace apps/api` 통과.
- 아래 명령으로 잠금, 기존 수집과 CLI/Cron 회귀의 9개 suite를 실행했다. 수정한 suite를 재검증해 고유 테스트 총 124개가 통과했다.
- 잠금 통합 테스트는 `mvp3_step21_<UUID>` 별도 DB를 생성하고 제거한다. 실제 세션 소유 정보, 접수부터 종료까지 같은 연결 유지, ROLLBACK과 잠금 해제 및 연결 반환의 무응답, 새 연결의 잠금 재획득을 검증했다. 기존 수집 회귀는 각 테스트의 격리 스키마와 모의 온통청년 응답을 사용했다. 실제 외부 수집과 개발 자료 변경은 없었다.
- 최초 DB 검증은 샌드박스의 로컬 접속 차단으로 실행하지 못해 DB 접근 권한으로 다시 실행했다. 초기 검증에서 테스트 배열 형식과 모의 연결의 누락 메서드를 수정했고, 불량 연결의 이전 반환 기대값을 폐기 기준에 맞췄다. 긴 SQL 도중 소켓을 닫아도 서버 세션이 즉시 사라지지 않는 것을 관측했다. 클라이언트는 5초 안에 대기를 끝내고 실제 해제는 새 연결의 후속 조회로 확인하도록 테스트를 분리했다. 실패한 첫 검증이 남긴 임시 DB도 제거했다.
- Step 21 변경 파일의 `git diff --check` 통과. 전체 작업 트리 검사에는 기존 Step 20 파일 `policy-collection-write.service.ts`의 빈 줄 공백 경고가 남아 있으며 해당 사용자 변경은 보존했다.

실제 Jest 실행 명령과 재검증 범위:

```bash
# 최초 회귀: 7개 suite 중 5개 통과, 잠금 통합과 수집 실행 통합의 수정 필요 항목 확인
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-lock.spec.ts test/ingestion-run.spec.ts test/ingestion-lock.integration.spec.ts test/ingestion-run.integration.spec.ts test/import-policies.integration.spec.ts test/policy-schedule.integration.spec.ts test/policy-storage-retry.integration.spec.ts
# 수정한 잠금과 수집 실행: 4개 suite, 80개 통과
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-lock.spec.ts test/ingestion-run.spec.ts test/ingestion-lock.integration.spec.ts test/ingestion-run.integration.spec.ts
# 추가 경계와 독립 CLI 및 실패 회귀: 3개 suite, 62개 통과
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-lock.spec.ts test/ingestion-cli-process.integration.spec.ts test/ingestion-failure.integration.spec.ts
# 늦은 연결 정리 실패의 안전한 로그까지 최종 확인: 1개 suite, 40개 통과
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-lock.spec.ts
```

Step 21의 미해결 실패는 없다. 소켓 종료 시도만으로 서버 잠금 해제를 확정하지 않는다. 종료 기록의 원자성과 실제 상태 확인과 기록 정리는 Step 22~23, CLI와 Cron의 실행 기록 연결은 Step 24에서 검증한다. T3-31~32, T3-37, T3-41은 이번 잠금 경계만 확인했으며 웹 접수와 전체 실행 기록 정리 흐름의 인수는 후속 Step에 남아 있다.

핵심 코드 읽는 순서: `ingestion-lock.service.ts`의 소유 정보와 연결점 → 같은 파일의 대기 제한, 롤백과 정리 → `ingestion-lock.spec.ts`의 늦은 응답과 실패 사례 → `ingestion-lock.integration.spec.ts`의 실제 세션 검증.

추천 커밋: `feat: 수집 잠금 소유 정보와 종료 처리 연결점 추가`.


## 36. Step 22 완료 — 실행 종료와 오류 기록 (2026-11-22)

사용자의 명시적 요청으로 기존 Step 20을 `ef55369`, Step 21을 `ef4af79`로 각각 커밋했다. 사용자 주석 변경을 포함한 현재 내용을 보존했고 `.vscode/`는 제외했다. AGENT_RULES, PLAN Step 22, SPEC 6.1, 6.4, 6.6절과 이전 완료 기록 및 관련 코드를 대조했다. 승인된 범위와 구현 사이에 작업을 막는 충돌은 없었다.

- Ingestion 소유 `services/ingestion-runs.service.ts`에 종료 처리를 추가했다. Repository의 `lockForFinish`로 실행 ID와 소유 세션이 일치하는 활성 행을 `FOR UPDATE`로 잠근 뒤, 원래 수집 연결의 cleanup을 기다리고 로그와 최종 SUCCESS 또는 FAILED를 저장한다. 종료된 행은 지연된 호출로 덮어쓰지 않는다.
- 로그의 반영 상태와 집계는 잠근 실행 행에서 다시 읽는다. 메모리의 오래된 UNKNOWN이나 건수로 COMMITTED 증거를 바꾸지 않으며, 로그 또는 원래 연결의 정리 실패에도 확정 집계를 보존한다. 반영 증거 없는 정상 종료 요청은 기록 오류로 처리한다.
- 종료 연결 확보는 5초, SQL 응답은 5초, 트랜잭션 전체는 BEGIN 직전부터 20초로 제한한다. DB의 lock_timeout과 statement_timeout은 5초, idle_in_transaction_session_timeout은 20초다. 시간 초과한 연결은 후속 SQL과 COMMIT을 차단하고 소켓 종료 및 오류를 지정한 풀 제거를 시도한다. 종료 기록 실패에도 원래 연결 정리는 계속하며 RUN_STATE / RECORD_WRITE_FAILED와 시간 초과 원인을 대체 로그에 남긴다.
- 로그 서비스에 선택적 제한 호출을 추가했다. 파일과 대체 로그를 각각 5초만 기다리고, 파일 실패 시 안전하게 정리한 실패 결과를 대체 로그에 남긴다. 기존 호출은 유지하며 기존 오류 변환은 로그 오류의 구체적인 안전 코드를 보존하도록 확장했다. 늦은 로그 완료는 DB 종료 상태를 갱신하지 못한다.
- 종료 서비스는 IngestionModule에 등록했다. 새 제품 파일은 소유 모듈의 services, 새 테스트는 기존 API test 위치에 배치했다. 실제 CLI/Cron의 실행 기록 연결은 Step 24에서 진행한다. API 계약, DB 스키마, Migration, 패키지와 화면 변경은 없다.

검증:

```bash
npm run typecheck
npm run build --workspace apps/api
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-runs.spec.ts test/ingestion-runs.integration.spec.ts test/ingestion-log.spec.ts test/ingestion-run.spec.ts test/ingestion-run-repository.integration.spec.ts test/ingestion-lock.spec.ts
npm run test --workspace apps/api -- --runTestsByPath test/ingestion-runs.integration.spec.ts
npm run test --workspace apps/api -- --runTestsByPath test/import-policies.integration.spec.ts
git diff --check
```

전체 타입 검사, API 빌드와 변경 공백 검사 통과. 첫 6개 suite의 82개 테스트가 통과했고, 실제 다음 실행의 새 접수 경쟁과 종료 COMMIT 응답 유실 사례를 보강한 종료 통합 테스트 10개도 통과했다. 기존 CLI 통합 테스트 5개까지 통과해 고유 테스트는 7개 suite, 총 88개다. 별도 DB `mvp3_step22_<UUID>`를 생성하고 종료 후 제거했다. 실제 6초 SQL에 대한 클라이언트의 5초 대기 중단, DB에서 이미 확정된 종료 COMMIT 응답 유실, 실행 행 잠금 경쟁과 종료 상태 보존을 검증했다. 가상 시간으로 연결, SQL, COMMIT, 반환의 무응답과 20초 전체 상한, 파일 및 대체 로그의 5초 상한과 늦은 완료를 확인했다. 외부 온통청년 호출은 실행하지 않았다.

Step 22의 미해결 실패는 없다. 종료 기록 자체가 실패해 남은 활성 행을 판정하는 실행 기록 정리는 Step 23에서 구현한다. 종료 COMMIT 응답이 불명확하면 새 연결이 실제 DB 결과를 확인하며, 원래 수집의 반영 증거와 이미 확정된 종료 상태를 되돌리지 않는다. T3-35~37, T3-42, T3-45 중 이번 종료 경계를 검증했고 전체 수집 연결 및 운영 조회 인수는 후속 Step에 남겼다.

핵심 코드 읽는 순서: `ingestion-runs.service.ts`의 finish → `ingestion-run.repository.ts`의 lockForFinish와 조건부 갱신 → `ingestion-log.service.ts`의 제한된 기록 및 대체 기록 → `ingestion-runs.integration.spec.ts`의 확정 결과 보존과 다음 실행 경쟁.

추천 커밋: `feat: 수집 실행 종료 기록과 오류 처리 추가`.

## 37. Step 23 완료 — 재시작 후 실행 상태 확인과 기록 정리 (2026-11-23)

AGENT_RULES → PLAN Step 23 → SPEC 6.5~6.6절과 T3-36, T3-38~43 → Step 22 완료 상태 → 실행, 잠금과 저장소 구현을 대조했다. Step 22는 `e625c40`으로 커밋된 상태였으며, 범위를 바꿔야 하는 문서와 코드의 충돌은 없었다. 기존 미추적 `.vscode/`를 보존했다.

- `IngestionRunsService.recover`는 새 전용 연결에서 실제 수집 잠금을 확인한다. 잠금을 얻으면 활성 실행 및 종료됐지만 UNKNOWN이 남은 행을 `FOR UPDATE`로 다시 읽어 상태를 정리한다. 잠금이 사용 중이면 현재 DB, 고정 키, PID와 원본 정밀도의 세션 시작 시각을 대조해 현재 실행 또는 실행 정보 확인 중을 반환한다.
- 활성 실행은 `RUN_STATE / PROCESS_INTERRUPTED`와 INTERRUPTED로 정리하고 실제 종료 시각은 NULL로 유지한다. 원자적으로 저장된 COMMITTED와 집계는 보존하며, 배타적 잠금 아래 증거가 없을 때만 NOT_COMMITTED로 확정한다. 이미 FAILED 또는 INTERRUPTED인 행은 UNKNOWN만 해소하고 기존 상태, 단계, 오류와 종료 시각을 보존한다.
- `recoverWhileLocked`는 새 접수에서 같은 수집 잠금을 계속 보유할 연결점이다. 기존 종료 행 잠금을 기다린 후 최신 상태를 다시 읽으므로 확정된 SUCCESS 및 FAILED를 중단으로 덮어쓰지 않는다. Repository의 조건부 갱신은 실행 ID, 소유 세션과 이전 상태 및 갱신 건수 확인을 유지한다.
- 실행 기록 정리 연결 확보는 5초, DB 응답은 30초, 잠금 해제 및 반환은 5초로 제한한다. 시간 초과 후 SQL과 COMMIT을 차단하고 연결을 폐기한다. 상태 검사나 실행 기록 정리 실패는 안전한 원인으로 기록하며, 새 연결에서 조회 가능한 최근 기록과 `isRunning=null`을 반환한다. 기록 조회까지 실패하면 기존 오류 필터가 처리할 안전한 503 예외를 전달한다.
- 제품 변경은 Ingestion 소유 서비스 2개와 저장소 1개다. 테스트는 기존 API test 및 fixtures 위치에 추가했다. API 계약, DB 스키마, Migration, 패키지와 화면 변경은 없다.

검증: 최종 8개 테스트 묶음의 114건 통과, 전체 타입 검사와 API 빌드 및 변경 공백 검사 통과. 별도 프로세스의 접수, 수집 중, COMMIT 전후 강제 종료, 마이크로초 단위 소유 불일치, 종료와 실행 기록 정리의 실제 행 잠금 경쟁, 같은 잠금의 새 접수, 남은 UNKNOWN 및 DB 장애 회복을 확인했다. 실제 31초 SQL에서 30초 응답 상한과 늦은 상태 변경 차단을 확인했고, 기존 CLI 독립 프로세스 회귀도 통과했다. 별도 DB에서 실행 기록 정리 함수를 직접 호출한 SELECT 결과도 남겼다. 상세 명령, 출력과 증거는 [Step 23 검증 리포트](reports/step-23.md)에 기록했다.

Step 23의 미해결 실패는 없다. 독립 소유 프로세스 검증은 실제 잠금과 실행 저장소를 사용하며, 실제 CLI의 기록 연결까지 완료한 것으로 보지 않는다. CLI와 Cron의 공통 실행 연결은 Step 24, HTTP 부팅과 운영 조회 연결 및 실제 503 응답 검증은 Step 25에 남아 있다. 실제 외부 온통청년 호출과 운영 환경 전환은 수행하지 않았다. 중지돼 있던 기존 DB 컨테이너를 시작했으며, 검증용 DB와 스키마는 제거했다. 개발 정책 자료는 변경하지 않았다.

핵심 코드 읽는 순서: `ingestion-runs.service.ts`의 recover와 recoverWhileLocked → 같은 파일의 전용 연결 대기 및 폐기 → `ingestion-run.repository.ts`의 lockForRecovery, markInterrupted와 resolveUnknown → `ingestion-lock.service.ts`의 findOwner.

추천 커밋: `feat: 실제 잠금과 반영 증거에 따른 수집 실행 기록 정리 추가`.

## 38. Step 24 완료 — CLI와 Cron에 공통 실행 기록 연결 (2026-11-23)

사용자 요청으로 Step 23을 `36f7321`로 커밋하고 Step 24를 진행했다. 기존 미추적 `.vscode/`는 보존했다. AGENT_RULES, PLAN Step 24, SPEC 6장과 이전 완료 기록 및 실제 CLI, 예약 실행, 수집 및 저장 코드를 대조했으며 범위를 바꿀 충돌은 없었다.

- `IngestionService.importPolicies`가 실제 CLI와 예약 실행에서 접수, 진행, 반영 증거 및 종료 기록을 연결한다. CLI는 CLI, 예약 작업은 CRON을 전달한다. 수집 잠금 획득 뒤 같은 연결에서 이전 실행 기록을 정리하고 ACCEPTED를 저장한 후 DB가 만든 실행 ID로 파일 로그를 시작한다. RUNNING과 큰 단계 갱신을 기록하고 수집을 실행한다.
- 전체 검증과 변환이 끝난 수집 시각을 DB 시계에서 읽어 원본과 실행 증거에 같이 사용한다. 저장 전에 UNKNOWN을 영속화하고, 기존 saveCollection의 beforeCommit에 COMMITTED, 확정 집계와 수집 시각을 기록한다. 증거 저장 실패는 정책 저장 전체를 취소하며 40P01과 40001의 기존 한 번 재시도는 유지한다.
- 정상 롤백을 확인한 경우에만 NOT_COMMITTED로 기록한다. COMMIT 응답 유실은 원래 연결을 먼저 폐기하고 새 연결의 실행 증거를 조회한다. 확정 결과가 보이면 메모리와 최종 로그 집계를 복원하며, 증거가 없으면 UNKNOWN을 유지한다. 새 연결은 정책 저장을 다시 실행하지 않는다.
- 잠금 서비스의 종료 연결점에 실행 종료 서비스를 연결했다. 별도 연결의 실행 행 잠금 아래 원래 연결 정리, 최종 로그와 상태 확정 순서를 지킨다. 선택적 오류 변환 콜백은 실제 수집 오류와 정리 중 추가된 오류를 안전한 요약으로 기록한다. 파일 및 대체 로그에 대기 상한을 적용하고 기록 실패도 관측한 실패로 보존한다.
- 기존 테스트의 수집용 격리 스키마에 실행 엔티티와 Migration을 포함하고 공통 생성 함수를 갱신했다. 실제 CLI의 파일 및 DB ID, CRON 출처, 저장과 증거의 원자성, 증거 쓰기 충돌 재시도, 강제 종료 후 다음 실제 수집의 실행 기록 정리를 검증했다. API 계약, DB 스키마 및 Migration, 패키지 변경은 없다.

검증은 관련 17개 묶음의 총 220건 모두 통과했다. 전체 회귀에서는 219건 통과, 연결 수 관측 테스트 1건 실패였으며, 수정 묶음 재검증과 최종 DB 실패 회귀 9건 통과를 반영한 결과다. 초기에 수집 트랜잭션 전에 실행되는 실행 기록 정리 COMMIT에 실패를 주입하던 테스트도 실제 정책 저장 단계로 맞췄다. 기존 파일 실패의 성공 및 미확정 0건 기대값은 SPEC의 실패 및 NULL 집계 기준으로 일치시켰다. 전체 타입 검사, API 빌드와 변경 공백 검사도 통과했다. 실제 CLI의 실행 행, 원본, 검수, 공개 자료 SELECT와 파일 로그는 [Step 24 검증 리포트](reports/step-24.md)에 기록했다.

개발 API 이미지를 빌드해 실행했고 실제 HTTP 상태 확인은 200이었다. 같은 컨테이너의 CLI 앱도 공통 서비스를 등록하며 예약 모듈을 로드하지 않는 것을 확인했다. 로컬 빌드와 컨테이너의 CLI 및 주요 수집 서비스 파일 해시가 일치한다. 기존 자동 수집은 한국 시각 04:00에 활성 등록됐으며 다음 실행은 2026-11-24 04:00이다. 기존 실행 테이블 Migration 적용 및 활성 실행 없음도 실제 조회했다. 개발 정책의 수동 재수집은 실행하지 않았다.

Step 24의 미해결 실패는 없다. 외부 온통청년 응답은 모의 자료를 사용했고 DB와 실제 CLI 및 등록된 예약 타이머는 실제 흐름을 사용했다. 실제 외부 호출과 운영 전환은 후속 인수 범위다. HTTP 부팅 및 운영 조회 API는 Step 25, 웹 접수 API는 Step 29에서 연결한다. Step 24 변경은 검토할 수 있게 미커밋 상태로 남겼다.

핵심 코드 읽는 순서: `ingestion.service.ts`의 importPolicies → 같은 함수의 onAcquired, beforeCommit과 finish 연결 → `ingestion-runs.service.ts`의 readEvidence와 finish → CLI 및 policy-schedule.service.ts의 실행 출처 전달.

추천 커밋: `feat: CLI와 예약 수집에 공통 실행 기록 연결`.

## 39. Step 24 후속 수집 리팩토링 (2026-11-24)

`56d3aac` 이후 CLI와 예약 수집의 접수, 수집, 저장 및 종료를 직접 호출하도록 정리했다. 파일과 대체 로그 장애는 별도 경고이며 업무 결과는 DB 실행 기록으로 판정한다. 정책과 실행 증거는 같은 트랜잭션에서 확정하며, 종료 행 잠금 아래 원래 연결을 정리한다. 수집, 실행 기록 정리, 종료에서 쓰는 연결 대기 및 폐기 처리를 공유한다.

실시간 온통청년 호출은 외부 HTTP 400 및 403에서 부분 저장 없이 종료했다. 별도 DB에서 보관 원문 3,860건을 실제 CLI로 저장하고 파일 로그를 차단한 동일 자료 재수집까지 확인했다. 전체 API 테스트 2,925건과 타입 검사, 빌드가 통과했으며 같은 빌드의 개발 API에서 04시 예약 등록을 확인했다. 실행 ID, DB 조회 결과와 핵심 코드 읽는 순서는 [Step 24 후속 검증 리포트](reports/step-24-refactor.md)에 기록했다.

## 40. Step 25 완료 — 수집 상태와 실행 기록 조회 API (2026-11-27)

AGENT_RULES, PLAN Step 25, SPEC 6.5~6.6절과 7장, Step 24 후속 완료 기록 및 실제 코드를 대조했다. 승인된 범위를 바꿔야 하는 충돌은 없었다. 사용자가 수정 중인 `reports/step-24-refactor.md`는 보존했다.

- 관리자 수집 컨트롤러를 `admin/controllers/`에 추가하고 AdminModule에서 IngestionModule의 실행 서비스를 호출하도록 연결했다. 현재 상태, 실행 목록과 UUID 상세의 세 GET 경로에 기존 쿠키 인증, 공용 입력 검증, 호출 제한과 응답 캐시 금지를 적용한다. 없는 실행은 `404 INGESTION_RUN_NOT_FOUND`다.
- 현재 상태 조회는 기존 실행 기록 정리 함수를 먼저 실행하고 마지막 정상 실행과 선택적 requestId의 접수 행을 연결한다. 실제 잠금과 일치하는 실행만 currentRun으로 표시하며, 잠금만 있으면 실행 정보 확인 중, 잠금 확인 실패는 `isRunning=null`, DB 조회도 불가능하면 503으로 구분한다. 마지막 정상 실행은 SUCCESS와 COMMITTED를 모두 만족하는 행 중 종료 시각 내림차순, ID 오름차순으로 고른다.
- 목록은 읽기 전용 REPEATABLE READ(같은 조회 시점을 유지하는 반복 읽기) 트랜잭션에서 건수와 항목을 읽고 접수 시각 내림차순, ID 오름차순으로 정렬한다. 20/50/100건, 빈 결과와 초과 페이지 계약을 유지한다. 목록, 상세와 상태는 같은 응답 변환을 사용하며 소유 세션 정보와 원본 진단 필드를 제외하고 UTC 시각을 반환한다.
- HTTP 앱 생성에서 기존 실행 기록 정리 함수를 호출한다. 실패하면 안전한 부팅 경고를 남기고 후속 조회에서 재확인한다. 실제 CLI가 별도 프로세스로 계속 실행되는 동안 HTTP 앱만 재시작해도 해당 실행을 중단 처리하지 않는 것을 검증했다. 새 DB 스키마, Migration, 패키지와 화면 변경은 없다.

관련 회귀는 **10개 묶음, 225건 모두 통과**했다. 신규 HTTP 통합 테스트 38건, 전체 타입 검사와 API 빌드, 변경 공백 검사도 통과했다. 실제 DB 연결과 CLI 및 HTTP 로그인 흐름을 사용했으며 신규 CLI 테스트의 외부 응답만 기존 고정 자료로 대체했다. 실제 잠금, 종료, 실행 기록 정리, 조회 시점의 일관성, 인증과 query 오류, 404/500/503 및 기존 일괄 검수를 확인했다.

별도 보존 DB의 실제 온통청년 수집 실행 `b661c964-d5fd-451a-9fb7-6098851029a8`을 새 빌드의 HTTP 로그인 후 세 GET API로 조회했다. 신규 3,998건과 SUCCESS/COMMITTED 및 마지막 정상 시각이 일치했고 조회 전후 실행 요약 SELECT 결과가 같았다. 개발 API도 최신 이미지로 반영해 `localhost:4000`의 상태 확인 200과 인증 없는 수집 조회 401을 확인했다. 기존 04시 예약은 활성 상태로 유지됐다. 상세 증거와 실제 명령은 [Step 25 검증 리포트](reports/step-25.md)에 기록했다.

Step 25의 미해결 실패는 없다. 이번 작업에서 실시간 외부 재수집은 실행하지 않았고 기존 실제 성공 기록을 사용했다. 테스트용 격리 DB는 제거했고 사용자 보존 DB 및 개발 자료는 유지했다. 수집 화면은 Step 26부터, 웹 접수 POST는 Step 29에 남아 있다.

핵심 코드 읽는 순서: `admin-ingestion.controller.ts`의 세 GET → `ingestion-runs.service.ts`의 findStatus, findList와 toView → `ingestion-run.repository.ts`의 findLastSuccessful와 findPage → `main.ts`의 createApplication.

추천 커밋: `feat(mvp3-step25): 수집 상태와 실행 기록 조회 API 연결`.

## 41. Step 26 완료 — 현재 수집 상태와 실행 상세 화면 (2026-11-28)

AGENT_RULES, PLAN Step 26, SPEC 7.2절과 8.3절, Step 25 완료 기록과 실제 조회 API 및 관리자 화면을 대조했다. 시작 시 Git 변경은 없었고 승인 범위를 바꿔야 할 문서와 코드의 충돌은 없었다.

- 공통 관리자 메뉴에 “수집 운영”을 추가하고 `/admin/ingestion`을 연결했다. 실제 쿠키 인증과 같은 출처 프록시를 거쳐 현재 상태를 읽고 현재 실행을 우선, 없으면 마지막 실행 ID를 상세 API로 조회한다. 기록이 없으면 빈 상태를 표시한다.
- 현재 상태에는 실제 실행 여부, ID와 방식, 시작 시각, 마지막 서버 확인 단계와 마지막 정상 수집 시각을 표시한다. 한국 시각으로 변환하며 마지막 정상 수집은 기존 API가 선택한 SUCCESS+COMMITTED 실행의 collectedAt을 사용한다. 잠금만 사용 중이거나 상태가 불명확하면 실행 정보 확인 중 또는 확인 불가로 표시한다.
- 실행 상세는 실행 결과와 DB 반영 여부를 분리하고 신규, 변경, 동일, 누락, 검수 생성과 대체 및 공개 조회수 갱신의 일곱 집계를 표시한다. result=NULL은 건수 확인 불가, INTERRUPTED는 종료 결과와 실제 종료 시각 확인 불가로 안내한다. DB 반영 후 마무리 실패는 반영 완료와 확정 집계 및 실패 원인을 함께 보여준다.
- 공용 응답 스키마로 상태와 상세를 검사하고 실패 코드를 고정 한국어로 변환한다. 알 수 없는 코드는 안전한 일반 문구를 사용하고 원문 예외나 오류 응답 본문은 출력하지 않는다. 현재 상태와 상세의 오류 및 재조회는 각 영역에서 제공하며 401은 기존 인증 해제 흐름에 연결한다. 새로고침은 현재 상태와 기본 실행 상세를 다시 읽는다.
- 새 페이지, 상세 컴포넌트와 공통 표시 변환은 기존 배치 기준에 따라 `apps/web/app/admin/ingestion/`에 두었다. API와 DB 스키마, Migration(스키마 변경 기록), 공용 계약과 저장소 패키지 변경은 없다. SPEC 변경이 없어 SPEC_SUMMARY는 변경하지 않았다.

전체 타입 검사와 API 빌드, 최종 웹 이미지 빌드가 통과했다. 별도 DB와 실제 API, 프로덕션 웹 및 로그인으로 브라우저 13건, 기존 수집 조회 HTTP 통합 38건, 총 51건이 모두 통과했고 최종 종료 코드도 0이었다. 실제 잠금과 저장소로 상태별 기록을 준비했으며 일부 장애 응답만 대체했다. 별도 보존 DB의 실제 온통청년 성공 실행을 정상 로그인과 메뉴 진입으로 조회해 신규 3,998건, 반영 완료와 마지막 정상 시각을 확인하고 실제 SELECT 전후 동일함을 검증했다. 상세 명령, 결과와 캡처 경로는 [Step 26 검증 리포트](reports/step-26.md)에 기록했다.

정지돼 있던 기존 DB와 API를 다시 시작하고 개발 웹을 새 빌드로 재생성했다. `http://localhost:3000/admin/ingestion`의 기존 관리자 로그인과 실제 상태 조회 200 및 빈 기록 표시를 확인했다. 개발 DB는 아직 실행 기록이 0건이며, 보존 DB의 실제 수집 자료를 개발 DB에 복사하지 않았다. 검증 도구와 브라우저용 공유 라이브러리 및 한글 글꼴은 `/tmp`에서만 준비했다.

Step 26 범위의 미해결 기능 실패는 없다. 실행 기록 목록과 페이지 및 URL 선택 복원은 Step 27, 자동 갱신과 탭 복귀 및 Retry-After(재요청 가능 시각) 처리는 Step 28, 웹 접수와 시작 버튼은 Step 29~30에 남아 있다. 실제 외부 재수집과 운영 전환은 수행하지 않았다. 사용자 보존 DB와 개발 정책 자료는 유지했으며 커밋은 실행하지 않았다.

핵심 코드 읽는 순서: `ingestion/page.tsx`의 현재 상태 조회와 기본 상세 선택 → `ingestion-run-detail.tsx`의 실행 결과와 DB 반영 증거 분리 → `ingestion-display.tsx`의 한국 시각과 안전한 원인 변환 → `admin-ingestion.live.mjs`의 실제 조회 및 오류 복구.

추천 커밋: `feat(mvp3-step26): 수집 운영 상태와 실행 상세 화면 연결`.

## 42. Step 26 후속 화면 개선 — 카드 구분과 데이터 가독성 (2026-11-28)

사용자 요청으로 수집 운영 화면의 현재 상태와 선택한 실행 상세를 각각 독립된 카드로 분리했다. 라벨보다 실제 값을 크게 표시하고, 현재 상태 및 실행 결과와 DB 반영 여부는 배지로 강조했다. 빈 값과 실패 없음은 회색으로 낮추되 확인 불가의 주의 의미는 유지했다. 주요 네 집계는 큰 수치 타일, 보조 세 집계는 간결한 행으로 배치하고 모바일에서 줄바꿈과 열 개수를 조정했다.

조회와 기본 선택, 인증 및 오류 복구의 동작은 유지했다. 제품 변경은 `ingestion/` 아래 세 화면 파일과 `admin.css`이며 API와 DB, 공용 계약, 패키지 변경은 없다. 전체 타입 검사와 기존 브라우저 13건이 종료 코드 0으로 통과했다. 실제 온통청년 수집 보존 기록을 정상 로그인과 메뉴 진입으로 조회해 신규 3,998건, 마지막 정상 시각과 DB 조회 전후 동일함을 다시 확인했다. 데스크톱과 390px 캡처 및 상세 검증은 [Step 26 리포트 10절](reports/step-26.md#10-사용자-요청에-따른-화면-가독성-개선-2026-11-28)에 기록했다. 기존 Step 26 검증과 이번 화면 개선의 실행 결과를 구분하며 후속 Step의 범위는 유지한다.

검증 후 개발 웹 컨테이너를 새 빌드로 재생성했다. 기존 관리자 로그인으로 `http://localhost:3000/admin/ingestion`의 상태 조회 200, 독립 카드와 빈 기록을 확인했다. web, api와 db는 모두 정상이며 개발 실행 기록은 0건, 잔여 검증 DB는 0개다. 커밋은 실행하지 않았다.

추천 커밋: `style(mvp3-step26): 수집 운영 카드와 데이터 가독성 개선`.


## 43. Step 26 추가 개선 — 총 집계와 상태별 안내 및 42개 화면 검수 (2026-11-28)

사용자의 추가 요청에 따라 총 집계(신규+변경+동일+누락), 굵은 항목 라벨, 제목 영역과 주요 아이콘을 추가했다. 실패 원인을 상세 상단의 빨간 영역으로 옮기고 빈 시각도 테두리와 굵기로 강조했다. 현재 실행이 없을 때 반복 빈 항목을 줄이고, 모바일 상세는 두 열로 배치했다. 긴 집계는 넓은 열로 전환해 겹침과 잘림을 해결했다. 접수와 실행 중의 NULL 집계는 대기, 종료 후에는 확인 불가로 안내하며 DB 상태 값은 유지한다. 사용자가 승인한 표시 변경을 SPEC 8.3절에 반영했다.

전체 타입 검사, 기존 브라우저 13건과 웹 빌드가 통과했고 개발 컨테이너를 갱신했다. 다른 예시 데이터 14가지에 1280/768/390px를 적용한 42장 캡처에서 총 집계와 응답 형식 검사를 통과했으며 넘침 요소는 0개였다. 실제 보존 수집 3,998건도 정상 로그인과 메뉴 진입으로 다시 조회하고 DB 전후 동일함을 확인했다. 상세 증거와 사진 묶음은 [Step 26 리포트 11절](reports/step-26.md#11-발견된-화면-문제-수정과-전체-사례-재검수-2026-11-28)에 기록했다. 예시 데이터는 브라우저에서만 사용했으며 API와 DB 스키마, 패키지 변경 및 커밋은 없다.


## 44. Step 26 집계 디자인 정리 (2026-11-28)

사용자 요청으로 총 집계를 제목 옆으로 옮겨 작게 표시하고, 네 판정 수치의 크기를 줄여 색상을 각각 구분했다. 보조 집계의 제목과 건수를 붙여 작은 상자로 묶고 하단 안내 문구를 제거했다. 중복 집계 스타일도 정리했다. 합계 계산과 긴 수치의 열 전환은 유지했다. 전체 타입 검사와 웹 빌드 및 재생성, 14가지 사례의 3개 화면 폭 검증을 완료했다. 상세 증거는 [Step 26 리포트 12절](reports/step-26.md#12-집계-영역의-크기와-간격-정리-2026-11-28)에 기록했다. API와 DB, 패키지 변경 및 커밋은 없다.


## 45. Step 27 완료 — 실행 기록 목록과 상세 선택 (2026-11-28)

사용자의 명시 요청에 따라 Step 26 전체 구현과 후속 디자인 및 검증 문서를 `b110754`로 커밋하고 작업 트리가 깨끗함을 확인한 뒤 Step 27을 진행했다. PLAN, SPEC 7.1절과 8.3절 및 실제 코드를 대조했으며 범위를 바꿀 충돌은 없었다.

- 기존 카드와 집계 스타일을 유지하면서 실행 기록 목록을 `ingestion-run-list.tsx`에 추가했다. 기존 API로 접수 시각 기준의 모든 방식/결과를 읽고 20/50/100건과 페이지 이동, 빈 상태, 초과 페이지의 한 번 복구 및 목록 오류 재조회를 제공한다.
- 목록 선택은 상세 API와 runId 주소에 연결한다. 주소 재진입과 뒤로/앞으로 이동을 복원하며 페이지 이동과 전체 새로고침에서도 선택한 상세를 유지한다. 현재 상태는 별도로 조회하고 유지한다. 변경한 선택을 즉시 표시하며 요청 취소와 순서 검사로 늦은 이전 응답이 덮어쓰지 못하게 한다.
- UUID 주소 오류와 실제 없는 실행 404는 상세 영역에서 안내하고 목록 선택으로 복구한다. 각 영역의 로딩, 빈 결과와 오류를 구분하며 401은 기존 인증 해제로 연결한다. 새 패키지, API 계약, DB 스키마와 제품 정책 변경은 없다.

신규 7건과 기존 13건, 총 20개 브라우저 검증이 모두 통과했고 최종 종료 코드도 0이다. 실제 격리 DB의 혼합 42건과 잠금을 유지한 현재 실행으로 페이지/주소/선택 보존을 검증했다. 일부 지연/오류/건수 축소 응답만 대체했다. 실제 온통청년 보존 수집 3,998건은 정상 로그인과 목록 선택을 거쳐 상세를 다시 읽고 DB 조회 전후 동일함을 확인했다. 전체 타입 검사와 웹 이미지 빌드도 통과했다. 상세 증거는 [Step 27 검증 리포트](reports/step-27.md)에 기록했다.

개발 웹을 새 빌드로 재생성해 `http://localhost:3000/admin/ingestion`에서 기존 관리자 로그인과 빈 실행 목록을 확인했다. 개발 DB의 실행 기록 0건과 기존 보존 수집 자료를 유지했다. 중단된 최초 검증의 임시 DB는 합성 실행 2건, 정책 0건을 확인한 뒤 제거했다. 자동 갱신과 탭 복귀는 Step 28, 웹 수집 시작은 Step 29~30에 남겼다. Step 27 변경은 미커밋 상태로 둔다.

핵심 코드 읽는 순서: `ingestion/page.tsx`의 주소 복원과 선택 및 상세 응답 검사 → `ingestion-run-list.tsx`의 페이지 조회와 복구 → `admin-ingestion.live.mjs`의 실제 혼합 기록과 주소/선택 보존 검증.

추천 커밋: `feat(mvp3-step27): 수집 실행 기록 목록과 선택 주소 복원 연결`.


## 46. Step 28 완료 — 수집 조회 자동 갱신과 탭 복귀 (2026-11-28)

Step 27 완료와 깨끗한 작업 트리를 확인한 뒤 PLAN, SPEC 8장 공통 인증 및 8.3절과 실제 화면을 대조했다. 승인된 범위를 바꿀 충돌은 없었다.

- 기존 화면의 상태, 선택 상세와 현재 목록 페이지 조회를 `ingestion/use-ingestion-queries.ts`에 모았다. 모든 조회가 끝난 뒤 최소 5초 간격으로 다음 주기를 예약하고, 숨긴 탭에서는 반복을 멈춘다. 종료 결과를 반영하면 자동 조회를 끝낸다. 각 GET 사이에 종료돼 일부 응답만 실행 중이어도 최종 결과를 한 번 더 확인한다.
- 탭 복귀와 수동 새로고침은 과거 상세, 선택 주소와 목록 페이지를 보존한다. 복귀 이벤트는 한 번으로 모으고, 진행 중 주기와 겹치면 끝난 뒤 한 번만 다시 읽는다. 선택이나 페이지 변경 전의 늦은 응답은 취소와 수명 검사로 무시한다.
- 갱신 중 기존 표시를 유지하고, 연결 오류 시 마지막 상세와 목록을 보존하며 영역별 오류를 안내한다. 현재 상태 실패를 수집 대기로 바꾸지 않는다. 429의 초와 HTTP 날짜 형식 Retry-After(재조회 대기 안내)를 따르며, 조회와 수동 버튼 및 복귀 재조회를 제한한다. 401은 기존 공통 인증으로 보호 화면과 반복 조회를 정리한다.

기존 20건과 신규 8건, 총 28개 브라우저 검증이 통과했고 두 분리 실행의 종료 코드도 0이다. 최초 연결 오류 표시 실패의 수정, 최종 일괄 실행 중단과 분리 재실행 근거는 [Step 28 검증 리포트](reports/step-28.md)에 기록했다. 실제 격리 DB와 API 및 운영 빌드의 Next.js 웹을 사용했고, 오류 응답과 탭 상태 등 주입 범위를 구분했다. 지연 및 503/429 인증 재확인 중에도 과거 상세와 목록 2페이지를 유지했다. 전체 타입 검사와 웹 이미지 빌드도 통과했다.

실제 온통청년 보존 수집 3,998건은 정상 로그인과 메뉴 진입 후 수동 조회, 탭 복귀와 주소 재진입으로 확인했고 실행 행의 모든 조회 컬럼이 전후 동일했다. 개발 웹도 새 빌드로 재생성해 `http://localhost:3000/admin/ingestion`에서 기존 계정 로그인과 빈 목록을 확인했다. 개발 DB는 실행 기록 0건, 원본 3,963건, 검수 1,056건, 공개 정책 3,391건이다. 이번 중단된 검증의 임시 DB는 합성 실행 1건, 정책과 검수 0건 및 접속 세션 0개를 확인하고 제거했으며 임시 웹 빌드도 정리했다.

새 패키지, API 계약, DB 스키마, 모듈 의존 관계 또는 제품 정책 변경은 없다. 웹 수집 접수와 미확정 요청 ID 처리는 Step 29~30, 세 수집 경로의 경쟁 검증은 Step 31에 남겼다. 새 외부 수집과 실제 DB 장애는 이번 조회 Step에서 실행하지 않았다. Step 28 변경은 미커밋 상태로 둔다.

핵심 코드 읽는 순서: `use-ingestion-queries.ts`의 `refresh`와 예약 및 영역별 조회 → `page.tsx`와 `ingestion-run-list.tsx`의 표시 연결 → `admin-ingestion.live.mjs`의 자동 갱신 검증.

추천 커밋: `feat(mvp3-step28): 수집 조회 자동 갱신과 탭 복귀 상태 보존`.

## 47. Step 29 완료 — 웹 수집의 비동기 접수 API (2026-11-28)

AGENT_RULES, PLAN Step 29, SPEC 6.2절과 7장, Step 28 완료 기록 및 공통 수집 코드를 대조했다. 승인 범위를 바꿀 충돌은 없었다. 시작 시 남아 있던 Step 28의 웹 코드와 테스트, PLAN, SUMMARY 및 리포트 변경을 보존했다.

- 관리자 `POST /admin/ingestion/runs`에 기존 쿠키 인증, Origin(요청 출처), JSON 및 requestId 검증을 연결하고 인증된 관리자 이름을 처리자로 전달한다. 접수 행의 자동 COMMIT(트랜잭션 확정)을 확인한 뒤 202와 실행 ID를 먼저 반환하며 전체 수집은 같은 서비스가 계속 소유한다. CLI와 예약 수집은 같은 공통 실행의 전체 완료를 기다린다.
- 같은 requestId는 최초 조회와 잠금 획득 후 재조회로 기존 실행을 반환한다. 접수 COMMIT 전에는 일시적 409와 currentRunId=NULL을 허용하고, 확정 후에는 상태 조회 및 동일 POST에서 같은 실행을 확인한다. 다른 실행 중에는 안전한 409와 현재 실행 ID를 반환한다. 중복 경로는 이미 확보한 연결을 재사용하고 기존 중복 로그로 종료한다.
- 접수 INSERT의 오류나 무응답은 원래 연결을 폐기한 뒤 새 연결에서 접수 행을 확인한다. 확인한 접수는 종료 정리까지 마친 기록으로 응답하며, 잠금 연결을 잃은 작업이 늦게 외부 수집을 시작하지 않게 한다. HTTP 연결이 접수 COMMIT 전에 종료돼 응답을 잃어도 서버 소유 수집과 실행 기록은 유지한다. 백그라운드 작업의 예외는 기존 DB와 파일 로그 처리 후 안전한 진단으로 수렴한다.
- 제품 소스는 기존 수집 서비스, 실행 조회 서비스, 관리자 컨트롤러와 공통 오류 필터 4개 파일이다. 신규 HTTP 통합 테스트는 기존 API 테스트 폴더에 추가했다. 계획된 POST 계약을 연결했으며 DB 스키마, Migration(스키마 변경 기록), 패키지, 모듈 의존 관계와 화면은 변경하지 않았다. SPEC 변경이 없어 SPEC_SUMMARY는 변경하지 않았다.

관련 회귀 18개 묶음, 267건이 종료 코드 0으로 통과했다. 중복 접수 경로를 마지막으로 정리한 뒤 신규 HTTP 통합 21건도 재통과했다. 실제 로그인과 HTTP 앱, 격리 PostgreSQL, 정책 저장과 로그를 사용했으며 장애 재현용 외부 응답과 SQL 대기는 주입 범위를 구분했다. 접수 COMMIT 전 경쟁, 동시 요청, 접수 기록 오류와 SQL 무응답, 응답 유실, HTTP 연결 종료 후 수집 완료 및 기존 CLI와 예약 동작을 확인했다. 전체 타입 검사, API 빌드와 변경 공백 검사도 통과했다.

별도 빈 DB에서 빌드된 HTTP 서버에 실제 로그인해 실시간 온통청년 웹 수집을 실행했다. 70ms에 202와 실행 ID를 받고 80페이지 수집 후 SUCCESS/COMMITTED, 신규 원본과 검수 대기 각각 3,997건, 공개 0건을 확인했다. 실제 DB, 접수 및 종료 응답과 파일 로그 84건의 실행 ID가 일치했다. 수집 중 최종 빌드의 다른 HTTP 프로세스에서도 동일 요청 200과 다른 요청 409 및 실행 1건을 확인했고, 종료 후 같은 POST도 200이었다. 성공 자료가 있는 `mvp3_step29_real_f8379c2962154e39a97a528aaad91466` DB는 보존했다. 상세 증거와 실제 명령, DB SELECT는 [Step 29 검증 리포트](reports/step-29.md)에 기록했다.

개발 API를 최신 이미지로 재생성했다. 로컬과 컨테이너의 주요 실행 파일 해시가 일치하며 직접 API와 기존 웹 프록시에서 상태 확인 200 및 인증 없는 접수 POST 401과 no-store를 확인했다. 기존 04시 예약은 활성 상태로 유지됐다. 개발 DB는 반영 전후 실행 0건, 원본 3,963건, 검수 1,056건과 공개 정책 3,391건으로 같았다. 기존 웹 컨테이너와 사용자 보존 자료는 유지했다.

Step 29 범위의 미해결 기능 실패는 없다. 물리 DB 장애는 미실행이며 시작 버튼과 미확정 요청 ID 보관은 Step 30, 웹/CLI/Cron 전체 경쟁 및 강제 재시작 검증은 Step 31에 남았다. 신규 테스트용 격리 DB는 정리했고 실제 외부 수집 성공 DB만 후속 확인을 위해 보존했다. 커밋은 실행하지 않았다.

핵심 코드 읽는 순서: `admin-ingestion.controller.ts`의 `start` → `ingestion.service.ts`의 `startWeb`과 `execute` → `ingestion-runs.service.ts`의 `findByRequestId`와 `toView` → `api-exception.filter.ts`의 안전한 중복 응답 → `admin-ingestion-start.integration.spec.ts`의 COMMIT 전 경쟁과 연결 종료 검증.

추천 커밋: `feat(mvp3-step29): 웹 수집 비동기 접수와 동일 요청 재확인 연결`.


## 48. Step 29 후속 리팩토링 — 접수와 실행 책임 분리 (2026-11-28)

사용자가 가독성 개선과 acceptRun, executeAcceptedRun, startWebRun 명칭을 승인했다. 수집 서비스의 접수와 실행을 분리하고 컨트롤러 및 기존 HTTP 테스트의 메서드 참조를 맞췄다. 접수용 Promise 생성과 두 콜백을 제거했으며, 새 접수에 연결·소유자·진행 정보를 넘겨 같은 잠금을 유지한다. 웹은 접수 결과를 반환하고 CLI와 예약은 실행 완료까지 기다린다. 접수 응답 유실의 확인과 종료 처리는 접수 단계에서 끝내고, 정상 실행의 종료 처리는 finishAcceptedRun에 모았다.

관련 18개 묶음 267건과 최종 HTTP 21건, 전체 타입 검사와 API 빌드 및 공백 검사가 통과했다. 실제 외부 수집도 새 격리 DB에서 18ms 접수 후 SUCCESS/COMMITTED, 신규 원본과 검수 대기 각각 3,997건, 공개 0건을 확인했다. 같은 요청 재접수는 200이며 실행은 1건이었다. 성공 DB `mvp3_step29_refactor_real_b6106616484146b9a54acca9513f7432`는 보존했다. 상세 증거는 [Step 29 리포트 10절](reports/step-29.md#10-사용자-승인-후-접수와-실행-책임-분리-2026-11-28)에 기록했다.

API 계약, DB 스키마, 모듈 관계와 패키지는 변경하지 않았다. Step 30은 진행하지 않았고 커밋은 실행하지 않았다.

핵심 코드 읽는 순서: startWebRun/importPolicies → acceptRun → executeAcceptedRun → finishAcceptedRun.

추천 커밋: `refactor(mvp3-step29): 수집 접수와 실행 책임 분리`.


## 49. Step 30 완료 — 수집 시작과 접수 재확인 (2026-11-30)

PLAN Step 30과 SPEC 8.3절, Step 29의 완료 상태 및 실제 접수 API와 기존 조회 화면을 대조했다. 착수 시 Git 변경은 없었고 설계 충돌은 없었다.

- 서버가 현재 유휴임을 확인한 경우에 수집 시작을 제공한다. 신규와 변경의 검수 안내, 접수 중 표시와 중복 제출 방지를 연결했다. 성공하면 같은 실행을 상세에 선택하고 목록 첫 페이지를 갱신한다.
- 새 요청은 requestId를 만들고 sessionStorage(탭별 세션 저장소)의 지정 키에 저장한 뒤 실제 읽기 확인을 거쳐 POST한다. 접수 응답의 대기는 15초이며 유실이나 오류, 409 뒤에는 자동 POST 없이 원래 요청을 확인한다.
- 새로고침, 화면 재진입과 재로그인에서 같은 ID를 현재 상태 query에 합쳐 requestedRun을 확인한다. NULL, 다른 CLI/Cron 실행과 조회 오류, 인증 종료는 ID를 정리하는 근거가 아니다. 같은 요청의 종료와 DB 반영 확정이 확인된 경우에만 정리하고 UNKNOWN은 보존한다.
- 미접수 확인은 5초 간격 최대 12회이며 이후 수동 재조회를 제공한다. 서버 유휴를 확인한 관리자의 명시적 접수 재시도는 같은 ID를 사용한다. 저장소 접근, 기록, 형식과 정리 실패를 안내하고 조회 기능은 유지한다.
- 기존 조회 주기와 숨긴 탭 및 복귀, 과거 상세 선택과 목록 페이지 보존을 유지했다. 새 웹 내부 처리는 같은 수집 폴더의 use-ingestion-request.ts에 배치했다. API, DB, 공용 계약과 프로젝트 패키지는 변경하지 않았다.

최종 브라우저 47건과 실제 외부 수집 1건, HTTP 회귀 59건, 총 107건이 통과했고 타입 검사와 API 및 웹 빌드도 통과했다. 실제 로그인과 시작 버튼에서 온통청년 수집을 완료하고 격리 DB의 원본과 검수 대기 각각 3,997건, 공개 0건 및 SUCCESS/COMMITTED를 확인했다. 일반 장애 검증은 외부 응답 또는 브라우저 응답 대체와 구분했다. 상세 증거와 초기 검증 수정 사항은 [Step 30 리포트](reports/step-30.md)에 기록했다.

개발 웹을 새 빌드로 재생성해 http://localhost:3000/admin/ingestion 에서 사용할 수 있다. 실제 로컬 로그인과 메뉴 진입 및 시작 버튼 활성화를 확인했고 개발 DB의 실행 0건, 원본 3,963건, 검수 1,056건과 공개 3,391건은 전후 동일했다. 캡처는 .local/mvp3-step30/에 보존했다. 다음 작업은 Step 31의 세 수집 경로와 재시작 통합 검증이며 수행하지 않았다. 커밋은 실행하지 않았다.

추천 커밋: `feat(mvp3-step30): 수집 시작과 미확정 요청 접수 재확인 연결`.

---

## 50. Step 31 완료 — 세 수집 경로와 재시작 통합 검증 (2026-11-30)

PLAN Step 31, SPEC 6장과 8.3절, Step 30 완료 상태 및 실제 수집 코드를 대조했다. 착수 시 Git 변경과 설계 충돌은 없었다. 제품 코드의 결함은 발견하지 않았고 현재 단계의 통합 검증과 완료 문서만 추가했다.

`apps/api/test/ingestion-paths.live.mjs`에서 빌드된 실제 HTTP 서버와 독립 CLI(명령줄 실행), 등록된 Cron(예약 실행)을 별도 DB에서 실행했다. 웹 요청은 정상 로그인과 기존 Next.js 프록시를 통과한다. 전용 준비 파일은 `test/fixtures/ingestion-paths.preload.cjs`와 `ingestion-paths-api.cjs`에 배치했다. 외부 응답과 경계 대기를 제어하는 일반 검증과 실제 온통청년 호출을 구분하며 업무 저장과 잠금 및 실행 기록은 원래 구현을 사용한다.

세 경로의 선점 순서 6가지에서 한 실행만 저장했고 중복 웹은 409, CLI는 종료 코드 2, 예약은 중복 로그로 끝났다. 세 경로 각각 접수, 외부 호출, COMMIT(트랜잭션 확정) 전후 강제 종료 12가지 조합에서 실제 HTTP 부팅이 기록을 정리했다. 저장 전 중단은 INTERRUPTED/NOT_COMMITTED, 저장 후 중단은 INTERRUPTED/COMMITTED와 확정 집계를 유지했다. 뒤 수집은 후보를 중복 생성하지 않았다.

API를 강제 재시작해도 독립 CLI의 PID와 backend_start(세션 시작 시각)가 실제 잠금 보유자와 일치하며 진행 상태가 유지됐다. 접수 응답을 잃은 뒤 CLI 또는 예약이 실행 중이어도 원래 요청은 기존 웹 실행으로 확인됐다. 종료 행 잠금 중 새 접수와 상태 조회가 기다린 뒤 정상 종료를 보존했고, 종료 로그 지연 중에도 새 수집이 가능했다. 격리 DB만 접속 차단하고 해당 DB 세션을 종료했을 때 실제 프록시는 503을 반환했으며 복구 후 기존 정상 실행을 보존했다.

신규 통합 25건, 관련 회귀 18개 묶음 267건과 실제 외부 연동 1건, 총 293건이 통과했다. 타입 검사, API 빌드, 신규 JS 구문과 공백 검사도 통과했다. 실제 외부 호출은 기존 페이지 크기 50과 요청 간격 3초로 WEB, CLI, CRON을 각각 완주했다. 첫 수집은 원본과 검수 후보 각각 3,997건을 저장했고 뒤 두 수집은 동일 3,997건과 신규 후보 0건이었다. 세 실행 모두 SUCCESS/COMMITTED이며 공개는 0건이다. 실행 ID, 확정 집계, 마지막 정상 수집 시각과 파일 로그가 일치했다.

검증용 DB는 종료 후 제거하고 이름으로 조회해 0행을 확인했다. 상세 관측값과 실행 명령 및 로그 위치는 [Step 31 검증 리포트](reports/step-31.md)에 기록했다. 개발 DB의 실행 0건, 원본 3,963건, 검수 1,056건과 공개 3,391건은 전후 동일했다. 개발 서비스와 기존 보존 DB는 변경하지 않았다.

Step 31 범위의 미해결 실패는 없다. 실제 04시까지 기다리거나 물리 전원을 차단하는 검증은 수행하지 않았다. 예약은 원래 04시 등록을 확인하고 검증용 시각으로 앞당긴 실제 타이머를 사용했다. 제품 기능, API 계약, DB 스키마, 모듈 책임, 패키지와 환경 파일은 변경하지 않았으며 SPEC과 SPEC_SUMMARY를 유지했다. 화면 변경이 없어 개발 웹을 재생성하지 않았다. Step 32의 전체 회귀 및 검증 대응표는 진행하지 않았고 커밋은 실행하지 않았다.


## 51. Step 32 완료 — 전체 회귀와 검증 대응표 (2026-11-30)

Step 31 완료, 착수 시 깨끗한 작업 트리와 PLAN 및 SPEC의 일치를 확인했다. Step 32의 전체 회귀와 검증 누락 보완 및 T3-01~51 대응표만 진행했다.

- API 전체 99개 파일, 2,986건과 중복 실행을 제외한 웹 회귀 332건, 합계 3,318건이 통과했다. 웹은 기존 관리자 6개 파일, 일괄 확인과 재조회, 실제 중요도·개별 검수·응답 유실, 수집 조회·접수 및 공개 탐색을 포함한다. 초기 실행의 자원 경합과 준비 실패는 순차 실행으로 분리했고 각 검증의 마지막 결과로 집계했다.
- T3-23의 실제 교착 검증 누락을 보완했다. 기존 일괄 HTTP(웹 요청) 통합 테스트에서 PostgreSQL 순환 대기를 만들고 실제 `40P01`, 첫 시도의 ROLLBACK(트랜잭션 취소), 새 트랜잭션의 1회 재시도와 뒤 후보 처리 및 공개 UUID(고유 식별자) 보존을 승인·거절 각각 확인했다.
- 수집 화면의 합성 기록 준비 중 마이크로초 시작 시각과 JavaScript 밀리초 수집 시각이 역전돼 발생한 제약 위반을 수정했다. 테스트 준비에서 실제 DB 시간을 2ms 진행시키고 같은 42건 페이지·주소·선택 흐름과 정상·실패 집계 3건을 재검증했다. DB 제약조건과 제품 코드는 유지했다.
- 전체 타입 검사와 API 빌드, 수정 후 API 타입 검사 및 웹 테스트 구문 검사가 통과했다. 5,000건의 세 정렬 p95(95백분위 응답 시간)는 924.72~958.93ms, 요청당 SELECT(조회)는 1회였다.

[Step 32 검증 리포트](reports/step-32.md)의 2절에 51개 시나리오의 검증 위치, 현재 회귀 결과, 남은 인수 조건과 담당 Step을 정리했다. 50개에는 회귀 또는 이전 실제 실행 근거가 있고 T3-47의 실제 백업 복원은 Step 34 미실행으로 남겼다. 전체 시나리오의 최종 충족 판정은 Step 35에서 한다. 상세 실행 명령, 초기 실패와 재실행, 성능, DB 행과 HTTP 응답은 리포트에 기록했다.

개발 DB의 공개 3,391건, 원본 3,963건, 검수 1,056건, 실행 0건과 지역 537건 및 전체 행 해시는 순차 회귀 전후 동일했다. 이번 검증 DB는 제거했고 최종 Step 32 DB와 세션 조회가 각각 0행이었다. 기존 웹·API·DB 컨테이너는 모두 정상이다. 화면 변경이 없어 웹을 재생성하지 않았고 `http://localhost:3000`에서 유지했다. 제품 기능, API 계약, DB 스키마, 패키지와 SPEC 변경은 없다.

Step 32의 미해결 실패는 없다. 이번 실시간 온통청년 수집은 미실행이며 Step 30~31의 실제 근거와 구분했다. Step 33의 연결 웹 최종 인수, Step 34의 백업 복원·전환 재현과 Step 35의 대상 적용·첫 수집은 진행하지 않았다. PLAN은 Step 32 두 항목만 완료로 표시했고 전체 MVP3 완료 기준은 유지했다. 커밋은 실행하지 않았다.

핵심 코드 읽는 순서: `admin-batch-reviews.integration.spec.ts`의 T3-23 실제 교착 → 기존 `policy-review-transaction.ts`의 재시도 조건 → `admin-ingestion.live.mjs`의 합성 시각 준비와 42건 흐름 → Step 32 검증 대응표.

추천 커밋: `test(mvp3-step32): 전체 회귀와 검증 대응표 및 실제 교착 검증 보완`.


## 52. Step 33 완료 — 공개 및 관리자 웹 최종 인수 (2026-11-30)

Step 32 완료와 깨끗한 작업 트리, PLAN·SPEC·실제 구현의 일치를 확인했다. 실제 API와 격리 DB에서 연결 웹 인수를 진행했고 제품 소스의 수정은 필요하지 않았다.

- `admin-ingestion.live.mjs`에 `STEP33_ACCEPTANCE=1`로 실행하는 실제 외부 연결 인수를 추가했다. 정상 로그인과 실제 Next.js 프록시에서 시작 버튼을 누르고 202 접수, 80페이지 수집 및 원본·검수 후보 각각 3,997건의 SUCCESS/COMMITTED(정상 종료·DB 반영 확정)를 확인했다.
- 같은 탭에서 신규·최신순 2페이지 탐색, 상세 복귀와 새로고침의 응답 일치, 키보드 모달 확인과 승인 2건·거절 2건을 연결했다. 실제 DB의 처리 상태와 공통 사유, 승인 대상 외부 ID 및 공개 카드·상세 UUID(고유 식별자)를 대조했다. 쓰기는 수집·승인·거절 각각 1회였다.
- 기록 선택 주소와 새로고침, 오프라인 오류 안내 및 마지막 상세 보존, 연결 복구와 오류 해제, 쿠키 제거 후 실제 401과 재로그인 뒤 동일 실행·확정 집계 보존을 확인했다. 종료 파일 로그의 실행 ID·반영 상태·신규 건수도 DB와 일치했다.
- 관리자 고유 검증 260건, 공개 인수 4건과 실제 연결 인수 1건, 합계 265건이 통과했다. 기존 회귀의 고정 외부 응답과 장애·지연 주입은 실제 외부 호출과 구분했다. 전체 타입 검사, API 빌드, 수정한 JS 구문과 공백 검사도 통과했다.

최초 연결 인수는 통신 복구 후 화면 반영 전에 검사해 실패했다. 실제 응답과 오류 해제를 기다리도록 검증을 수정하고 새 빈 DB에서 같은 실제 외부 전체 흐름을 재실행해 통과했다. 보조 회귀의 경로 준비 실패 및 종료 코드 143 중단도 기록했다. 중단 전에 개별 성공이 확인된 검증만 보존하고 남은 접수 19건은 새 격리 DB에서 종료 코드 0으로 완료했다. 기대값·제품 코드·DB 제약조건은 낮추거나 바꾸지 않았다.

개발 DB의 공개 3,391건·원본 3,963건·검수 1,056건·실행 0건·지역 537건과 각 테이블 전체 행 해시는 전후 동일했다. 정상·중단 검증 DB를 모두 정리했고 최종 Step 30·33 접두사 DB와 세션은 각각 0개였다. 기존 컨테이너는 모두 정상이며 화면 변경이 없어 웹을 재생성하지 않았다. `http://localhost:3000`과 `/admin/ingestion`을 유지했다.

[Step 33 검증 리포트](reports/step-33.md)에 SPEC 대비 결과, DB 행·실제 입력과 응답·캡처 및 초기 실패·중단·재실행 경위를 기록했다. 원시 근거와 실행기는 `.local/mvp3-step33/`에 보관했고 Step 32 대응표의 후속 웹 인수 상태도 연결했다. API 계약·스키마·모듈 관계·패키지·환경·SPEC 변경은 없다.

Step 33의 미해결 실패는 없다. Step 34의 백업 복원·전환 재현과 Step 35의 대상 적용·첫 수집 및 전체 최종 판정은 수행하지 않았다. PLAN은 Step 33 두 항목만 새로 완료 표시했고 전체 MVP3 완료 기준은 유지했다. 커밋은 실행하지 않았다.

핵심 코드 읽는 순서: `admin-ingestion.live.mjs`의 Step 33 연결 인수 → 내부 `reviewsAfter`·`batch`의 실제 응답과 화면 대조 → 오프라인 복구·401·재로그인 및 `collectionSnapshot`·파일 로그 대조.

추천 커밋: `test(mvp3-step33): 실제 웹 연결 인수와 공개 및 오류 복구 검증`.


## 53. Step 34 완료 — 실행 기록 백업 복원과 별도 전환 재현 (2026-11-30)

사용자의 명시 요청으로 Step 33 변경 5개 파일을 `8ba5d9c`로 커밋한 뒤 Step 34만 진행했다. 선행 완료와 PLAN·SPEC·구현을 대조했고 제품 기능·API·DB 설계 변경은 필요하지 않았다.

- 기존 `backup-restore.live.cjs`가 실행 기록을 포함한 6개 테이블의 전체 행, 상태·반영 집계, 실행 목록·상세와 마지막 정상 실행까지 대조하도록 확장했다. 복원 API는 실제 부팅·수집 잠금·정리 절차를 통과하고 정상 유휴 상태를 반환했다.
- `mvp3-transition.live.cjs`에서 실제 MVP3 이전 백업을 별도 빈 PostgreSQL에 복원했다. 다른 연결 0개와 공통 수집 잠금을 확인하고 전환 직전 백업을 만든 뒤 동일 이미지의 Migration으로 3개 → 4개를 적용했다. 기존 정책·원본·검수·지역 전체 행과 공개 UUID·이력이 그대로였다.
- 같은 이미지의 실제 API와 CLI를 연결해 첫 수집을 완료했다. 신규 100건·변경 633건·동일 3,264건·누락 66건, 검수 생성 660건·대체 204건·공개 조회수 갱신 3,329건이었다. 실제 DB와 관리자 상태·상세, 같은 실행 ID의 종료 로그와 마지막 정상 수집 시각이 일치했고 미승인 공개 본문·UUID와 기존 처리 이력·로그 접두부는 보존됐다.
- 키를 비운 실제 CLI의 실패·미반영·NULL 집계도 확인했다. 새 API를 중지한 뒤 정상·실패 실행 2건을 포함해 다시 백업하고 별도 빈 DB에 복원했다. 공개 3,391건·원본 4,063건·검수 1,716건·실행 2건·지역 537건·Migration 4건의 전체 행 해시와 구조·API·로그가 일치했다. 전환 직전 백업도 또 다른 빈 DB에 복원해 기존 5개 테이블·3개 Migration과 실행 테이블 부재를 확인했다.

관련 통합 3개 파일 50건, 전체 전환 1건과 하위 실제 복원 1건, 고유 52건이 통과했다. 타입 검사, API·검증 이미지 빌드, JS 구문·공백 검사도 통과했다. 원시 근거는 `backups/mvp3-step34-6aa53066bf36-1796036524169/`와 `.local/mvp3-step34/`에 보관했으며 상위·하위 백업의 SHA-256을 검증했다.

초기 하위 테스트 재귀 실행 표시, PostgreSQL 부분 인덱스의 동등한 배열 형변환 표기, 추가 SQL 매개변수 형식과 ORM JSON 기본값 비교를 보완했다. 인덱스는 전체 허용 상태와 실제 4가지 중복 거부로, 기본값은 DB SQL 정의·빈 배열 값으로 검증했다. 전환 직전 복원 비교 연결에도 한국 시간을 명시했다. 별도 실제 CLI 실패 시도는 FAIL로 유지했고, 이후 실패 근거를 정리 전에 보관하도록 수정했다. 최종 전체 흐름은 새 환경의 실제 외부 호출부터 통과했다. 기대값·제품 엔티티·Migration·패키지를 낮추거나 변경하지 않았다.

기존 서비스의 6개 테이블 전체 행·로그·예약 설정은 전후 동일했다. 원래 API와 웹은 계속 정상 실행했고 접속 대상·환경 파일·기존 영구 볼륨은 변경하지 않았다. 생성한 컨테이너·볼륨·네트워크를 모두 정리했고 백업과 검증 이미지는 보관했다.

[MVP3 운영 지침](OPERATIONS.md)에 보존 대상·복원 완료 기준·분리 재현·후속 대상 전환과 실패 복구 절차를 기록했고 기존 MVP2 안내에 최신 도구의 실행 테이블 요구를 연결했다. [Step 34 검증 리포트](reports/step-34.md)에 실제 DB 행·응답·집계·이미지 ID와 초기 실패 및 재실행을 기록했다. Step 32 대응표의 T3-27·33·34·47에는 이번 완료와 Step 35 잔여 조건을 반영했다.

Step 34의 미해결 실패는 없다. 실제 대상 환경 적용과 첫 수집·단일 API·기존 Cron(예약 실행) 및 전체 최종 판정은 Step 35 미실행이다. PLAN은 Step 34의 3개 항목만 새로 완료 표시했고 전체 완료 기준은 유지했다. 제품 코드·API·DB 계약·환경·SPEC 변경은 없고 Step 34는 커밋하지 않았다.

핵심 코드 읽는 순서: `mvp3-transition.live.cjs`의 이전 백업 복원 → 동일 이미지 API·CLI 및 첫 수집 대조 → 하위 `backup-restore.live.cjs`의 `snapshot`·`verifyConstraints`·`apiSnapshot`과 기본값 대조 → 전환 직전 복원·기존 환경 보존·정리.

추천 커밋: `test(mvp3-step34): 실행 기록 백업 복원과 별도 환경 전환 재현`.


## 54. Step 35 완료 — 대상 환경 적용과 최종 인수 (2026-11-30)

선행 Step 34 커밋 `835c00d`와 PLAN·SPEC·실제 구현을 대조하고 기존 로컬 Docker 대상에 적용했다. 쓰기 종료·API 중지 후 최신 DB·로그를 백업하고 별도 빈 DB 복원을 통과했다. API·웹을 현재 소스로 빌드하고 같은 이미지의 Migration CLI로 기존 4개 적용과 추가 Migration 없음 및 전체 행 보존을 확인했다.

일반 Compose 시작이 이전 API 컨테이너를 재사용한 것을 이미지 대조에서 발견했다. 진행 중 수집의 결과를 보존하고 API를 명시적으로 재생성했다. 수집 전 이미지 일치 조건을 추가한 뒤 새 전체 수집을 다시 수행했으며 두 실행 모두 SUCCESS/COMMITTED로 남았다. 초기 관측 중의 500·브라우저 준비·로컬 로그 파싱 실패는 리포트에 별도 보존했다. 운영 지침에는 명시적 재생성과 수집 전 API·CLI 이미지 대조를 반영했다.

최종 실제 수집 `39b4ca44-264e-4510-a633-3728eff2ee84`는 `2026-11-30T22:42:56.311000+09:00`에 확정됐고, 집계는 `{"NEW": 0, "CHANGED": 0, "MISSING": 66, "UNCHANGED": 3997}`다. 실제 관리자 화면·DB·같은 runId 종료 로그가 일치했다. 공개 정책 3,391건의 UUID·본문·원문·해시, 기존 완료·대체 검수 이력과 로그를 보존했다. 실제 대상의 중요도 목록·상세 복귀·일괄 확인 및 상태 재조회·기록 선택과 주소 복원·모바일·공개 탐색을 확인했다. 실제 승인·거절 저장 인수는 Step 33의 격리 DB 근거를 연결했다.

전환 전·후 백업 복원 각각 1건과 최종 브라우저 2개 흐름이 통과했다. 전환 후 백업의 첫 시도는 종료 시 다른 DB 처리 1건을 관측해 실패했고, 해당 묶음을 보존한 뒤 연결 0을 재확인하고 같은 조건으로 새 백업을 검증했다. 당시 다른 처리의 종류는 확인하지 못했다. 최종 백업은 `backups/mvp3-step35-1796045204051/after/`이며 실제 실행 2건을 포함한 6개 테이블·제약·인덱스·API·로그가 빈 DB 복원본과 같았다. 최종 API 1개, API·CLI 이미지 일치, 기존 예약 `true`와 한국 시간 04:00을 확인했고 최신 웹은 http://localhost:3000 에서 사용할 수 있다.

[Step 35 검증 리포트](reports/step-35.md)에 전환·복원·실제 수집·화면 증거와 T3-01~51 최종 충족 판정을 기록했다. Step 32 회귀·Step 33 웹 인수·Step 34 전환 재현 근거와 이번 대상 적용을 합쳐 필수 실패·미실행이 없음을 확인했다. PLAN의 Step 35 3개 항목과 전체 완료 기준 8개를 완료 표시했다. 기존 회귀 수치는 이번 재실행으로 세지 않았다.

제품 소스·API·DB 계약·환경·패키지·SPEC 변경 없음. 기존 정지된 고아 컨테이너 안내는 별도 후속 검토이며 이번에 삭제하지 않았다. 커밋은 실행하지 않았고 MVP3 요청 범위를 마쳤다.

핵심 검토 순서: `OPERATIONS.md` 4절의 재생성·이미지 대조 → `reports/step-35.md`의 데이터 보존·복원 결과 → 같은 리포트 2절의 51개 최종 판정.

2026-12-01 작업 재개 후 웹·API·DB의 정상 실행 상태와 문서 공백 검사를 다시 확인했다. 추가 수집이나 데이터 변경은 수행하지 않았다.

추천 커밋: `docs(mvp3-step35): 대상 환경 전환과 최종 인수 결과 기록`.
