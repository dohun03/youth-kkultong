# MVP 3 Step 34 검증 리포트

- 작성 시각: 2026-11-30 20:09 KST(한국 표준시)
- Step 목표: 실행 기록을 포함한 실제 백업·빈 DB 복원과 별도 환경의 버전 전환 재현
- 선행 커밋: Step 33 `8ba5d9c` — 사용자 요청으로 커밋 완료
- 실행 환경: PostgreSQL 17.11, Node.js 24.18.0, 현재 소스로 빌드한 실제 Docker API(서버 요청 인터페이스)·CLI(명령줄 실행) 이미지
- 상태: Step 34 완료. 실제 대상 환경 적용과 전체 최종 판정은 Step 35 미실행

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN 완료 조건 | 백업·복원, 별도 전환·첫 수집, 대응표·운영 지침의 3개 충족 |
| 최종 검증 | 관련 API·DB 50건 + 전체 전환 1건 + 하위 실제 복원 1건, 고유 52건 통과 |
| 이관 | 실제 이전 백업의 Migration 3개 → 4개, 기존 정책·원본·검수·지역 보존 |
| 새 API·CLI | 같은 이미지 ID에서 API 인증·기록 조회와 실제 첫 수집 성공 |
| 첫 수집 | NEW=100, CHANGED=633, UNCHANGED=3264, MISSING=66, SUCCESS/COMMITTED |
| 새 버전 복원 | 6개 테이블 전체 행·UUID·검수 이력·정상/실패 실행 2건·제약·인덱스·로그 일치 |
| 전환 직전 복원 | 별도 빈 DB에서 기존 5개 테이블의 전체 행·3개 Migration과 실행 테이블 부재 일치 |
| 기존 환경 | DB 6개 테이블·로그·예약 설정 동일, 서비스 중지·접속 전환 없음 |
| 미검증 범위 | Step 35의 실제 대상 환경 전환·첫 수집·전체 최종 판정 |

전체 근거는 `backups/mvp3-step34-6aa53066bf36-1796036524169/`다. `verification.json`의 `status=PASS`, `originalUnchanged=true`, `cleanupSucceeded=true` 및 상위·`current-state/` 각각의 `SHA256SUMS`를 확인했다. 사전 복원 확인과 초기 실패는 최종 전체 전환 성공과 구분했다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[기존 환경 읽기 전용 기준 수집] --> B[새 빈 PostgreSQL에 실제 이전 백업 복원]
  B --> C[다른 접속 0과 수집 잠금 확인]
  C --> D[전환 직전 DB·로그 재백업]
  D --> E[새 이미지 Migration 3개에서 4개로 적용]
  E --> F[같은 이미지 새 API·인증·실제 CLI 첫 수집]
  F --> G[공개 UUID·본문·처리 이력·기존 로그 보존 대조]
  G --> H[키 누락 실패·미반영·NULL 집계와 정상 시각 유지 확인]
  H --> I[실제 API 중지·활성 실행 0 확인]
  I --> J[실행 증거 포함 백업과 또 다른 빈 DB 실제 복원]
  J --> K[전환 직전 백업도 별도 빈 DB에 복원]
  K --> L[기존 환경 불변·생성 자원 정리·근거 보관]
```

수집 잠금 안에서 저장 트랜잭션이 정책·후보·실행 증거를 함께 확정한다. 정상 수집의 집계와 같은 runId 파일 로그를 대조했고, 키 누락 실패에서는 실행 기록 외의 테이블이 그대로였다. 복원은 빈 DB의 단일 트랜잭션으로 수행했다. 구버전 API·CLI는 복원 환경에서 기동하지 않고 실제 다른 접속 0개를 확인했으며, 새 API는 실제로 기동·중지했다.

## 2. SPEC 대비 확인

| SPEC·검증 | 한글 설명 | 실제 근거 | 결과 |
|---|---|---|---|
| 5.3 / T3-27 | 새 실행 테이블만 추가, 기존 데이터 보존 | 새 이미지 실제 Migration, 이관 전후 전체 행 해시, 기존 통합 테스트 | 통과 |
| 5.3·9장 / T3-47 | 실행 요약을 포함한 백업의 실제 빈 DB 복원 | `current-state/verification.json`, 전체 6개 테이블·API·로그 대조 | 통과 |
| 6장 / T3-33 | 실행 결과·정상 시각·DB 증거·같은 ID 로그 일치 | 같은 이미지 실제 CLI, 관리자 상태·상세, 실제 DB·종료 로그 | 통과 |
| 6장 / T3-34 | 저장 증거 실패 시 전체 취소, 보존 데이터 유지 | 관련 기존 통합 테스트 50건에 원자성·롤백 포함, 실제 키 누락의 무반영 | 통과 |
| 9장 | 쓰기 중단·전환·첫 수집·복구 지점 | 분리 환경 접속·잠금 확인, 실제 API 시작·중지, 전환 직전 백업의 별도 복원 | 통과 |
| 9장 | 실제 대상 적용과 전체 인수 | 현재 Step에서 진행하지 않음 | Step 35 미실행 |

Step 32 대응표의 T3-27·33·34·47에 이번 근거를 연결하고 Step 35의 잔여 조건을 남겼다. 전체 T3-01~51의 최종 충족 판정은 Step 35에 남긴다.

## 3. 테스트 결과

실행 명령(저장소 루트):

```bash
npm run build --workspace apps/api
docker build --target api -t youth-kkultong-mvp3-step34:8ba5d9c .
npm run typecheck
node --test --test-reporter=spec apps/api/test/mvp3-transition.live.cjs
node /tmp/mvp3-step34-api.cjs
node --check apps/api/test/mvp3-transition.live.cjs
node --check apps/api/test/backup-restore.live.cjs
git diff --check
```

`mvp3-transition.live.cjs`가 실제 백업 검증기를 독립 Node 프로세스로 호출한다. 실제 대상 API를 멈추는 기본 명령으로 백업 검증기를 실행한 것으로 혼동하지 않는다. 하위 호출의 DB·API·백업 경로는 분리 환경의 생성 자원만 지정했다.

| 검증 | 종류 | 결과 |
|---|---|---|
| `ingestion-run-migration.integration.spec.ts`·`ingestion-run.integration.spec.ts`·`policy-collection-write.integration.spec.ts` | 격리 PostgreSQL 통합 | 3개 파일 50건 통과 |
| `mvp3-transition.live.cjs` | 실제 백업·Docker 이미지·외부 CLI·HTTP·복원 | 1건 통과 |
| 하위 `backup-restore.live.cjs` | 실제 pg_dump·pg_restore·HTTP·로그 | 1건 통과 |
| 타입 검사·API 및 새 이미지 빌드·JS 구문·공백 | 정적·빌드 검사 | 통과 |

실제 외부 호출은 최종 전환 흐름에서 수행했다. 50건의 기존 통합 검증은 고정 외부 응답·실패 주입을 사용하는 범위이며 실제 외부와 구분한다. 보관한 실제 수집 백업을 사용한 복원 사전 확인은 `networkExecutedThisRun=false`로 기록했고, 같은 복원 테스트의 중복 실행이므로 고유 52건에 다시 더하지 않았다.

### 초기 실패와 보완

- 첫 전체 실행은 하위 Node 테스트가 부모의 `NODE_TEST_CONTEXT`를 물려받아 실제 백업 검증을 생략했다. 결과 파일 부재를 실패로 처리했고, 독립 실행 환경으로 수정한 뒤 새 환경에서 재검증했다.
- 다음 실제 복원에서는 PostgreSQL이 부분 인덱스의 배열 전체 캐스트를 원소별 캐스트로 출력해 SQL 문자열 비교가 실패했다. 인덱스 본체와 전체 허용 상태·NULL의 실제 포함 여부를 비교하고, `ACCEPTED/RUNNING`의 4개 중복 조합을 실제 INSERT에서 거부하는지 추가했다.
- 복원 사전 확인 중 추가 SQL의 매개변수 형식 충돌을 명시적 `varchar(16)`으로 수정했다. JSON 기본값은 실제 정의가 엔티티의 SQL과 정확히 같고 값이 명세의 빈 배열인지 확인한 뒤 검증 인스턴스의 표현을 맞췄다. 다른 스키마 차이는 계속 실패한다. 제품 엔티티·Migration·라이브러리는 수정하지 않았다.
- 전환 직전 복원 비교의 두 DB 연결에도 한국 시간 옵션을 명시해 같은 시각의 문자열 표기 차이가 행 해시 비교에 섞이지 않게 했다.
- 별도 전체 실행의 실제 외부 CLI가 종료 코드 1로 끝난 시도가 있었다. 해당 시도는 FAIL과 원래 데이터 보존·정리 성공을 유지했으며 상세 원인은 당시 보존되지 않았다. 이후 실패 단계·안전한 실행 행·로그를 정리 전에 보관하도록 보완했다. 최종 전체 흐름은 새 환경에서 실제 외부 호출부터 다시 통과했다.

초기 FAIL을 PASS로 바꾸거나 보관 원문 재입력을 새 외부 호출로 사용하지 않았다. 초기 실패 목록은 `.local/mvp3-step34/initial-failures.json`에, 각 원시 결과는 해당 백업 폴더에 보존했다.

## 4. DB 상태 변화

새 전환 환경은 기존 서비스와 DB·네트워크·로그 볼륨을 분리했다. 다음 표는 실제 이전 백업 복원 → 새 이관 → 첫 수집·의도한 실패 → 다시 빈 DB 복원의 결과다.

| 테이블 (한글 설명) | 이전 백업 복원 | 새 이관 직후 | 새 버전 백업·복원 |
|---|---:|---:|---:|
| policies (공개 정책) | 3,391 | 3,391 | 3,391 |
| source_policies (원본) | 3,963 | 3,963 | 4,063 |
| policy_reviews (검수·이력) | 1,056 | 1,056 | 1,716 |
| ingestion_runs (실행 증거) | 테이블 없음 | 0 | 2 |
| regions (지역) | 537 | 537 | 537 |
| migrations (이관 기록) | 3 | 4 | 4 |

공개 UUID·본문과 기존 처리 완료 이력은 첫 수집 후에도 같았다. 공개 조회수·갱신 시각의 정당한 변경과 대기 후보의 대체는 분리해 검사했다. 수집의 총 입력은 NEW+CHANGED+UNCHANGED이고, MISSING은 이전 원본에서 추가 집계하는 누락이다.

복원 직후의 모든 행 해시·건수는 백업 원본과 같았다. 제약 이름·종류·적용 상태, 인덱스 구조와 부분 조건, Migration 시퀀스도 비교했다.

| 테이블 | 실제 건수 | 전체 행 체크섬 | 복원 결과 |
|---|---:|---|---|
| policies | 3,391 | 4d32bb95abe4a28938fccb86dd5606e6 | 일치 |
| source_policies | 4,063 | 144ac9b7fdcc9d42370f009b30ec29da | 일치 |
| policy_reviews | 1,716 | 209a512de14f7eb07c729d28aa2a649e | 일치 |
| ingestion_runs | 2 | 4c2ed3711d50102f3f5fc8a28c74e72a | 일치 |
| regions | 537 | 9321528ac6944aff3cfb0c706feebd70 | 일치 |
| migrations | 4 | 331ce200586ccb519dff82f46c402562 | 일치 |

아래 표본은 복원 DB에서 실제 SELECT한 결과다. 테이블별 최대 5행이며 원문·개인정보·비밀값은 싣지 않았다. 전체 허용 필드 표본은 `current-state/verification.json`의 `sampleRows`에 있다.

```sql
SELECT id, external_id, title, content_hash, view_count FROM policies ORDER BY id LIMIT 5;
SELECT id, external_id, last_collection_result, missing_count FROM source_policies ORDER BY id LIMIT 5;
SELECT id, kind, status, content_hash, base_content_hash FROM policy_reviews ORDER BY created_at DESC,id LIMIT 5;
SELECT id, trigger, status, commit_outcome, result, failures FROM ingestion_runs ORDER BY accepted_at,id LIMIT 5;
SELECT id, timestamp, name FROM migrations ORDER BY id LIMIT 5;
```

공개 정책:

| id (공개 UUID) | external_id (외부 ID) | title (제목) | view_count (조회수) |
|---|---|---|---:|
| 0003e52c-3586-44ce-894c-cc28a0b52660 | 20260918005400113452 | 청년친화도시 확산  | 161 |
| 0063f309-1388-425b-876e-1c9c0a6a6d70 | 20260408005400212625 | 예비부부 건강검진 사업 | 299 |
| 0069defe-8fa4-4bf3-bc61-36eb06593025 | 20250718005400211391 | 공유물품 대여사업 | 405 |
| 006abb78-3a41-49fe-9e9a-e7f34ab97045 | 20250103005400210044 | 창업보육센터 지원 | 1972 |
| 0078d540-f085-4a79-afeb-328d0c6b5481 | 20250918005400211767 | 지역특화 임대형 스마트팜 조성 | 453 |

수집 원본:

| id (원본 UUID) | external_id (외부 ID) | last_collection_result (최근 판정) | missing_count (연속 누락) |
|---|---|---|---:|
| 00074159-c834-42e3-b167-9953d196647d | 20261017005400213979 | UNCHANGED | 0 |
| 000b448e-50c0-46d6-8a69-7f87aadf6b6a | 20261018005400213980 | UNCHANGED | 0 |
| 0010aa15-bd04-4ab8-9b0a-60e5590b8fcd | 20250114005400110245 | UNCHANGED | 0 |
| 002bbdb3-bda7-4436-9bb3-30ed781bd6e2 | 20260929005400113686 | UNCHANGED | 0 |
| 00332b40-0f68-42f9-8606-b72447724496 | 20250618005400211060 | UNCHANGED | 0 |

검수 후보:

| id (검수 UUID) | kind (유형) | status (처리 상태) |
|---|---|---|
| 00f0bf33-ad06-475c-b640-647db80201a6 | CHANGED | PENDING |
| 01296da4-de77-4c2b-8281-da15ede23e3a | CHANGED | PENDING |
| 01680987-23fe-40b3-8869-30d5dc039c28 | CHANGED | PENDING |
| 01727630-f1f3-41c7-beb6-229ddffd6516 | CHANGED | PENDING |
| 01cfdca3-cd2f-43c6-908d-0ea06799cf61 | CHANGED | PENDING |

실행 증거:

| id (실행 UUID) | trigger (실행 방식) | status (종료 결과) | commit_outcome (DB 반영) |
|---|---|---|---|
| 2b5741ac-eb06-4e93-a7f6-20bb141b7bb8 | CLI | SUCCESS | COMMITTED |
| 5483d186-26e3-42d9-b09a-4e2be56d62fb | CLI | FAILED | NOT_COMMITTED |

이관 기록:

| id (이관 순서) | timestamp (이관 버전) | name (이관 이름) |
|---|---|---|
| 1 | 1792162800000 | CreatePolicies1792162800000 |
| 2 | 1792162801000 | CreateRegions1792162801000 |
| 3 | 1793199600000 | CreatePolicyReviewTables1793199600000 |
| 4 | 1795114800000 | CreateIngestionRuns1795114800000 |

복원한 기본값은 `'[]'::jsonb`, 실제 값은 빈 JSON 배열이다. 대표 정책 제약 9건·실행 증거 제약 5건·활성 실행 중복 4조합의 거부를 확인했고 전부 롤백했다.

기존 서비스의 원본 DB는 다음 읽기 전용 조회의 전후 결과와 로그별 SHA-256, 예약 설정을 비교했다.

```sql
BEGIN READ ONLY;
SELECT count(*)::int AS count,
       md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS checksum
  FROM policies t;
COMMIT;
```

같은 고정 조회를 6개 테이블에 적용했고 지역 정렬 키는 `code`다.

| 기존 테이블 | 시작 전 | 종료 후 | 전체 행 해시 |
|---|---:|---:|---|
| migrations | 4 | 4 | 동일 |
| ingestion_runs | 0 | 0 | 동일 |
| regions | 537 | 537 | 동일 |
| policy_reviews | 1,056 | 1,056 | 동일 |
| source_policies | 3,963 | 3,963 | 동일 |
| policies | 3,391 | 3,391 | 동일 |

원래 예약 값은 `true`였고 그대로 보존했다. 생성한 검증 자원은 정리했고 보관 DB·기존 볼륨·원래 이미지 태그를 변경하지 않았다.

## 5. 입출력 타입과 실제 예시

API 계약 변경 없음. 공용 타입 `packages/shared/src/admin-ingestion.ts`:

```ts
export interface IngestionRunResult {
  counts: { NEW: number; CHANGED: number; UNCHANGED: number; MISSING: number };
  reviewCreatedCount: number;
  reviewSupersededCount: number;
  publicViewUpdatedCount: number;
}
```

| 필드 | 타입 | 한글 설명 | 실제 값 |
|---|---|---|---|
| id | string | 정상 첫 실행 ID | 2b5741ac-eb06-4e93-a7f6-20bb141b7bb8 |
| status / commitOutcome | 문자열 구분 | 실행 결과와 반영 여부 | SUCCESS / COMMITTED |
| result | IngestionRunResult | 확정 집계 | 아래 실제 결과 |
| lastRun.id | string | 뒤 실패 실행 ID | 5483d186-26e3-42d9-b09a-4e2be56d62fb |
| 실패 실행 result | NULL | 미반영 실패의 미확정 집계 | NULL |

실제 첫 수집 API 응답의 핵심 집계:

```json
{
  "counts": {
    "NEW": 100,
    "CHANGED": 633,
    "MISSING": 66,
    "UNCHANGED": 3264
  },
  "reviewCreatedCount": 660,
  "reviewSupersededCount": 204,
  "publicViewUpdatedCount": 3329
}
```

정상 실행과 실패 실행을 모두 복원하고 마지막 정상 수집 ID `2b5741ac-eb06-4e93-a7f6-20bb141b7bb8`를 그대로 확인했다. 원본 비밀번호·키·서명 값·접속 URL은 보고서에 기록하지 않았다.

## 6. API 호출 결과

API 변경 없음. 새 실제 Docker API와 복원 검증기의 실제 HTTP 진입점을 사용했다.

| 호출 | 실제 결과 |
|---|---|
| GET /api/v1/health | 새 이미지의 정상 기동, 200 |
| 무인증 GET /api/v1/admin/ingestion/runs | 401 |
| POST /api/v1/admin/auth/login | 합성 계정 정상 로그인, 200 |
| GET /api/v1/admin/reviews | 중요도 필드와 실제 대기 건수 확인, 200 |
| GET /api/v1/admin/ingestion/status | 실제 CLI 진행·종료, 뒤 실패와 마지막 정상 실행 분리, 200 |
| GET /api/v1/admin/ingestion/runs/:id | 첫 실행 SUCCESS/COMMITTED와 실제 DB·로그 집계 일치, 200 |
| 복원본 공개·검수·수집 목록 및 대표 상세 | 원본 응답과 일치, 수집 목록 2건·대표 상세 2건 |

API 이미지와 실제 CLI 이미지 ID는 모두 `sha256:9d6528aee7b8e208954bf1736489bc22681267369f7d378678aee5e450544513`였다. 복원 API는 원래 부팅·정리와 잠금 확인을 통과해 `isRunning=false`, `activityWarning=NULL`을 반환했다.

## 7. 화면 확인

해당 없음. 화면 변경은 없으며 Step 33의 실제 웹 인수 근거를 유지했다. 기존 웹·API·DB는 계속 실행했고 웹 컨테이너를 재생성하지 않았다.

## 8. 남은 문제와 미검증 범위

- Step 34 범위의 미해결 실패 없음. 초기 실패와 복원 사전 확인은 별도로 보존하고 최종 전체 전환을 새 환경에서 통과했다.
- Step 35의 실제 대상 환경 쓰기 중단·최신 백업·적용·첫 수집·단일 API·예약 확인 및 T3-01~51 전체 최종 판정은 미실행이다.
- [MVP3 운영 지침](../OPERATIONS.md)에 위 절차·완료 기준·중단/반영 불명·실패 복구를 기록했다. 기존 DB에 역이관하거나 테이블·기록을 지우는 경로는 사용하지 않았다.
- 별도 후속 검토: 복원 검증 중 pg@9 관련 비실패 경고가 출력됐다. 현재 pg 8.23.1에서는 전체 검증이 통과했으며 라이브러리 업그레이드 시 별도 확인한다.
- 제품 코드·API·DB 계약·Migration·패키지·환경 파일 변경 없음. Step 33만 사용자 요청으로 커밋했고 Step 34는 커밋하지 않았다.
- 로컬 원시 근거: `backups/mvp3-step34-6aa53066bf36-1796036524169/`, `.local/mvp3-step34/`. 백업은 비공개 권한과 Git 제외를 유지한다.

## 9. 추천 커밋

- `test(mvp3-step34): 실행 기록 백업 복원과 별도 환경 전환 재현`
