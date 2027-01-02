# MVP 4 Step 7 검증 리포트

- 2027-01-02 한국 시간, WSL Ubuntu, PostgreSQL 17, Next.js, Chromium.
- 승인받은 재계획 브랜치 끝에서 작업했다. 과거 구현은 `mvp4/step-07`에 보존했다. 출처별 비교와 등급표, 경고 수집, 원문 점검 로직을 그 브랜치에서 선별해 가져왔다.

## 0. 한눈에 보기

두 출처의 변경 후보를 기존 대기 행에서 열어 삭제, 추가, 명시적 NULL과 원문 간 충돌을 비교했다. 서버 804건, 브라우저 56건이 통과했다. 실제 화면은 후보 4건을 두 너비에서 따로 검증했다. 영구 저장 구조 변경은 없다.

## 1. 동작 흐름

| 순서 | 위치와 함수 | 입력과 확인할 결과 | 검수 범위 |
|---|---|---|---|
| 1 | [검수 상세](../../../apps/web/app/admin/reviews/%5Bid%5D/review-detail.tsx) `ReviewDetail` | 대기 행의 검수 ID로 인증된 상세를 조회하고 응답 형식을 확인 | 흐름 확인 |
| 2 | [상세 조립](../../../apps/api/src/modules/policies/services/reviews/policy-reviews-read.service.ts) `findById` → [조회](../../../apps/api/src/modules/policies/repositories/policy-review.repository.ts) `findReviewDetail` | 읽기 전용 반복 읽기 트랜잭션 안에서 후보, 최신 원본, 현재 공개본을 조회. 후보가 없으면 404, 실패하면 롤백 후 연결 반환 | 상세 리뷰 |
| 3 | [원문 점검](../../../apps/api/src/modules/policies/rules/reviews/review-snapshot.ts) `inspectSnapshot` | 출처와 외부 ID, 수집 변환과 내용 해시 확인. 변경 후보의 당시 기준본과 후보, 최신 수집본 구분 | 상세 리뷰 |
| 4 | [변경 경로](../../../apps/api/src/modules/policies/rules/reviews/policy-field-diff.ts) `calculatePolicyFieldDiff` → [중요도](../../../apps/api/src/modules/policies/rules/reviews/policy-review-importance.ts) `calculatePolicyReviewImportance` | 기준본과 후보의 키 합집합에서 존재 여부와 원문을 비교. 미분류를 계속 모으고 최고 등급으로 요약 | 상세 리뷰 |
| 5 | [원문 비교](../../../apps/web/app/admin/reviews/%5Bid%5D/review-comparison.tsx) `ReviewWarnings`, `ReviewComparison`, `CurrentPublishedSnapshot` | 같은 수집 시점의 경고와 원문을 연결하고 현재 공개본은 별도로 표시 | 흐름 확인 |

### 핵심 학습 기술

- 키 존재 여부는 값과 따로 검사한다. 신설 필드는 양쪽 비교값이 모두 NULL이어도 변경본에만 존재할 수 있다.
- 반복 읽기는 상세 요청 중 다른 연결이 원문을 수정하더라도 해당 요청이 같은 시점의 자료를 읽게 한다. 후보 생성 당시 자료는 검수 행에 보관된 기준본과 변경본을 사용한다.

## 2. SPEC 대비 확인

| 명세 | 검증 결과 |
|---|---|
| 3장, 4.1 | 정부24 세 원문 행과 온통청년 최상위 키를 비교했다. 출처별 조회수만 달라지면 수집 원문을 갱신하고 검수 대기를 유지했다. |
| 4.3 | 날짜, 나이, 링크와 대상 충돌을 검수했다. 후보에서 잘못된 나이로 나온 필드가 최신 원본 경고에서는 빠졌다. |
| 7.2~7.3 | 기존 행에서 두 출처 제목으로 상세에 진입했다. 현재 공개본과 최신 상태에서 별도 조회수 값을 제거하고, 전체 원문 보기에서도 조회수를 숨겼다. 원문과 해시 보존 규칙을 유지했다. |

## 3. 테스트 결과

격리 시험용 PostgreSQL에서 실행했다. 명령의 환경 변수는 로컬 파일로 주입했다.

| 실행 | 확인 내용 | 결과 |
|---|---|---|
| `npm run typecheck` | 공용 타입, 서버, 웹 타입 검사 | 통과 |
| `npm run test --workspace apps/api -- 'admin-reviews.integration\|policies/reviews\|gov24-policy\|policies/collection\|admin-review-actions\|admin-review-batch'` | 단위와 실제 DB 통합, 관리자 인증과 상세, 변경 분류, 수집과 기존 검수 회귀 | 26개 파일 803/803 |
| `npm run test --workspace apps/api -- policy-collection-write.integration` | 정부24 조회수 변경 사례 추가 후 해당 파일 재실행 | 25/25, 신규 1건만 합산 |
| `node --test --test-concurrency=1 apps/web/test/admin-review-detail.browser.mjs apps/web/test/admin-accessibility.browser.mjs` | 비교, 현재 공개본, 처리 회귀, 키보드와 접근성 | 56/56 |
| 실제 웹에서 4개 대기 행을 2개 너비로 열기 | 로그인, 키보드 진입, 전체 보기, 열 넘침, 원문과 상세 응답 대조 | 8/8 |
| `git diff --check` | 공백 오류 | 통과 |

실행 로그는 작업 PC의 `.local/detail7/` 아래 `regress-final`, `views`, `browser-final`, `capture`에 있다.

### AI 코드 리뷰 결과

- 상세 응답에서 공개 기준본과 수집 시점이 섞이는지, 후보와 보관 기준본 중 하나가 손상돼도 정상으로 보이는지 확인했다. 해시가 다른 경우와 조회수만 다른 경우에 중요 및 분류 경고를 확인했다.
- 원문 링크를 검토했다. 위험한 정부24 주소는 문자로 표시했고 브라우저에서 실행 가능한 자바스크립트 링크 0개를 확인했다.
- 브라우저 최초 실행은 공유 라이브러리 탐색 경로 누락으로 중단됐다. 기존 검증용 경로로 실행한 뒤 현재 공개본 선택자가 품질 경고까지 가리켜 4건이 실패했다. 별도 클래스로 분리하고 56건을 다시 통과했다.
- 출처별 필드 매핑, 반복 응답 검증과 브라우저 모의 데이터는 AI 검증 위임 대상으로 분류했다. [상세 통합](../../../apps/api/test/admin/admin-reviews.integration.spec.ts), [등급 단위](../../../apps/api/test/policies/reviews/policy-review-importance.spec.ts), [수집 저장](../../../apps/api/test/policies/collection/policy-collection-write.integration.spec.ts)에서 확인한다.

## 4. DB 상태 변화

미리보기 전용 프로젝트에 기존 이관을 적용했다. 예시 준비 전 원본·공개·검수가 각 0건이었다. 원본과 공개본, 변경 대기를 각각 4건 준비했다. 검수 상세 검증 후 대기 수는 4건으로 유지됐다. 관리자 상세의 읽기 전용 검사는 별도 통합 테스트에서도 확인했다.

```sql
SELECT s.source, s.external_id, r.kind, r.status
FROM policy_reviews r JOIN source_policies s ON s.id = r.source_policy_id
ORDER BY s.external_id;
```

| source 출처 | external_id 외부 식별자 | kind 유형 | status 상태 |
|---|---|---|---|
| youthcenter | broken | CHANGED | PENDING |
| gov24 | DEMO7 | CHANGED | PENDING |
| youthcenter | same | CHANGED | PENDING |
| youthcenter | STEP7Y | CHANGED | PENDING |

조회수 재수집 통합 테스트에서는 정부24 목록의 1이 2가 됐다. 최초 후보 1건, 재수집 생성·대체 각 0건, 보관 원문 조회수 1을 확인했다. 실질 차이가 없는 변경 예시는 과거 손상을 재현하기 위해 미리보기 DB에 직접 넣었다.

## 5. 입출력 타입과 실제 예시

| 필드 | 자료형 | 한글 설명 | 정부24 응답 |
|---|---|---|---|
| review.importance | 문자열 | 후보 최고 중요도 | HIGH |
| changedFields | 배열 | 변경 경로와 양쪽 존재 여부 및 값 | serviceDetail.신설항목은 기준본 없음, 변경본 NULL |
| fieldImportance | 객체 | 변경 경로별 등급 | serviceList.등록일시 LOW, serviceDetail.신설항목 HIGH |
| qualityWarnings | 배열 | 변경본 경고 | INVALID_LINK, INVALID_VALUE, CONFLICTING_VALUE 등 6개 |
| latestSourceWarnings | 배열 | 최신 수집 경고 | 변경본에서 잘못됐던 supportConditions.JA0110 경고 해소 |
| latestSourceRaw | 객체 | 최신 경고를 확인하는 원문 | 시작 나이 21 |
| conditionLabels | 객체 | 정부24 지원조건 코드의 공식 명칭 | 정부24에서 코드와 원래 값을 함께 표시 |

## 6. API 호출 결과

로그인 후 실제 웹 프록시에서 `GET /api/v1/admin/reviews/{id}`를 호출했다. 데스크톱·모바일에서 각 4건이 200이었다. 온통청년 나이 변경과 키 삭제, 정부24 변경은 중요로 표시됐다. 손상과 실질 차이 없음은 모두 `INVALID_REVIEW_SNAPSHOT`을 반환했다. 없는 후보 404와 인증 실패는 관리자 회귀 테스트로 확인했다.

## 7. 화면 확인

[검수 대기](http://localhost:3000/admin/reviews)에서 제목에 초점을 두고 Enter로 열었다. '전체 항목 보기'에서 Space로 원문을 펼쳤다. 로그인 정보는 작업 PC의 `.local/admin-login.txt`를 사용했다.

| 화면 | 작업 PC 캡처 경로 | 확인 내용 |
|---|---|---|
| 온통청년 | `.local/detail7/youth-1366.png`, `youth-375.png` | 최저 나이 변경, 키 삭제, 전체 항목에 조회수 없음 |
| 정부24 | `.local/detail7/gov-1366.png`, `gov-375.png` | 전체 제목, 만 19세 이상과 만 20세 이상, 음수 나이, 잘못된 달력 날짜와 링크, 필드 없음과 NULL |
| 공개 목록 | 화면 문구를 실행 로그에 기록 | 두 너비에서 공개 화면 진입과 키보드 이동 확인 |

## 8. 남은 문제와 미검증 범위

정부24 실제 계정 호출은 Step 3 인수 대기다. 이 단계는 격리 예시로 관리자 상세를 검증했다. 목록 경고와 필터는 Step 8, 중복 관계 연결은 Step 11, 개별·일괄 승인 쓰기는 Step 13~14에 검증한다. 전체 저장소 일괄 테스트는 미실행이며 변경 경로와 기존 검수·수집 회귀를 실행했다.

### 병합 전 필수 확인

사용자 직접 검수와 원격 자동 검사는 대기 중이다. 상세의 원문 시점, 신규 필드의 중요도와 링크 처리, 목록 진입을 확인한다. 재계획 문서가 아직 기본 브랜치에 없으므로 병합 요청에서 계획 문서 커밋이 포함되는지 확인한다. 미리보기는 기존 7단계 웹과 서버를 중지한 뒤 별도 프로젝트로 구동했다. 이전 데이터베이스는 보존했다.

## 9. 추천 커밋

`feat(mvp4-step7): 두 출처의 검수 상세에 필드 변경과 원문 품질 경고 연결`
