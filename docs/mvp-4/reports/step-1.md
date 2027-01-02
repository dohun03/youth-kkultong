# MVP 4 Step 1 검증 리포트

- 작성 시각: 2026-12-09 15:42 (한국 시간)
- Step 목표: MVP3 복제본에 공통 저장 구조와 스냅샷별 공통 값 이관
- 실행 환경: Node.js 24.18.0, npm 11.16.0, PostgreSQL 17.11 (Debian 17.11-1.pgdg12+2), 기존 TypeORM과 NestJS
- 최종 DB: `youth-kkultong-mvp4-step1-27242`, `127.0.0.1:56370/mvp4_step1`
- 접속 설정: `.local/mvp4-step1/live-1796798023354/database.env` (권한 0600, Git 제외)
- 원시 근거: `.local/mvp4-step1/live-1796798023354/`, 테스트 로그: `.local/mvp4-step1/`

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| SPEC 충족 | 아래 Step 1 검증 항목 8개 모두 통과, PLAN 4개 항목 완료 |
| 테스트 | 최종 파일별 결과 API 101개 파일 3,022건 통과, 실제 이관·HTTP·복원 6건 통과. 중복 재실행 제외 합계 3,028건 |
| DB 상태 변화 | 기존 행 보존, Migration 4→5, 새 테이블 3개, 예약 2행, 중복 관계·그룹 0행 |
| API 호출 | 이전·현재 API의 공개 목록 3,391건 전체 응답과 UUID 상세 5건 동일 |
| 미검증 범위 | 후속 Step의 공통 수집·승인 쓰기, 중복 탐지, 새 검색·예약·대상 환경 전환 |

전체 회귀의 첫 완주에는 테스트 준비 코드에서 45건이 실패했다. 수정 후 실패한 6개 파일과 공통 규칙·이관 2개 파일의 155건이 모두 통과했다. 위 3,022건은 각 파일의 최종 결과를 합친 수치이며, 전체 명령 한 번의 무실패 결과를 뜻하지 않는다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[MVP3 덤프와 로그 SHA-256 검증] --> B[별도 PostgreSQL 17 복원]
  B --> C[이전 HTTP 공개 집합과 원본 해시 확인]
  C --> D[이전 API 중지와 다른 연결 0 확인]
  D --> E[표준 npm Migration 실행]
  E --> F[공통 컬럼·인덱스·관계·예약과 실행 CHECK 추가]
  F --> G[공개본·최신 원본·후보별 공통 값 계산]
  G --> H{전체 성공}
  H -- 성공 --> I[트랜잭션 확정]
  H -- 오류 --> J[스키마·값·검증 함수 모두 롤백]
  I --> K[전체 원문·해시·이력과 현재 HTTP 대조]
  K --> L[백업 재복원·새 기록 포함 재복원]
```

`migrationsTransactionMode='all'`, `synchronize=false`를 유지한다. 새 Migration은 활성 트랜잭션을 요구하며, 200행씩 읽고 새 파생 컬럼만 갱신한다. 원문·해시·기존 시각·상태를 UPDATE 대상에 넣지 않는다. 이관 실패 주입에서 새 스키마·예약 행·교체한 실행 검증 함수까지 원상복구됐다.

## 2. SPEC 대비 확인

| SPEC 항목 | 한글 설명 | 검증 방법 | 결과 |
|---|---|---|---|
| 2.1 / T4-02 | 공통 컬럼, 분야 허용값·NULL 원소, 조건 키·자료형·코드, GIN과 제목 인덱스 | 실제 잘못된 쓰기, 카탈로그 조회, 엔티티 테스트 | 통과 |
| 2.2 / T4-02 | UUID 쌍 순서·유일성, 같은 그룹의 대표 지연 외래 키, 삭제 제한 | 자기·역순·중복 쌍 거부, 대표를 먼저 만들고 소속을 나중에 연결, 제약 검사 시 다른 대표 거부 | 통과 |
| 2.3·8.3 | 두 출처의 04:00 비활성 초기값, 시간·버전 범위 | 실제 두 행과 CHECK 조회 | 통과 |
| 2.1·8.2 / T4-18 일부 | 출처별 요청·활성 실행, 과거·신규 JSON 집계, 실패 기능명 | 두 출처 동일 요청 허용, 같은 출처 중복 거부, 실제 JSON 쓰기 및 과거 전체 행 대조 | 통과 |
| 2.4·3.2 | 공개·최신 원본·후보 각각의 분야와 승인 근거의 지원 대상 | 서로 다른 일자리·주거·교육 스냅샷의 실제 이관 | 통과 |
| 3.2·6.3 | 분야·탐지 제목·조건 상태 계산과 승인 컬럼 대체 | 공통 계산 33건, 이관 통합 3건, 운영 규모 읽기 | 통과 |
| 2.4·4.1 / T4-01 | UUID·본문·링크·날짜·원문·조회수 원문·해시·이력·누락·실행 보존 | 기존 컬럼 전체 행 체크섬, 해시 10,136건 재계산, HTTP 전후 비교 | 통과 |
| 2.4 / T4-02 일부 | 관계·그룹 소속·예약·신규 실행을 포함한 백업 복원 | 별도 DB 두 차례 복원, 전체 행·제약·인덱스·시퀀스와 실제 오류 거부 | 통과 |

T4-01의 첫 중복 후보 생성은 Step 4, T4-02의 새 공통 수집·승인 재개는 후속 연결 단계, T4-18의 새 공통 집계 API 응답은 Step 2~3에서 검증한다.

공통 계산은 `ingestion/normalization/policy-common-v1.ts`의 고정 버전을 이관과 이후 수집·승인이 함께 쓰도록 배치했다. 이후 규칙 변경은 새 버전 파일에 추가해야 한다. `sprtTrgtAgeLmtYn`의 Y/N은 기존 조사에서 업무 의미가 미확인인 값이므로 이를 임의로 무제한으로 해석하지 않는다. 나이 범위·명시적 본문·예외와 코드 충돌을 사용하며 `0~0`은 UNKNOWN으로 보존한다.

## 3. 테스트 결과

실행 명령 (DB 접속 인증값은 마스킹):

```bash
npm run build --workspace apps/api
npm run typecheck
DATABASE_URL=**** npm run test --workspace apps/api
MVP4_KEEP_DB=1 node --test apps/api/test/live/mvp4-common-storage.live.cjs
DATABASE_URL=**** npm run test --workspace apps/api -- --runTestsByPath test/policies/collection/source-policy-storage.integration.spec.ts test/ingestion/execution/ingestion-success.integration.spec.ts test/policies/collection/policy-storage.integration.spec.ts test/policies/public/policy-public-write.integration.spec.ts test/policies/reviews/policy-review-checks.integration.spec.ts test/admin/admin-cli.integration.spec.ts test/ingestion/normalization/policy-common-v1.spec.ts test/database/common-policy-migration.integration.spec.ts
node --check apps/api/test/live/mvp4-common-storage.live.cjs
git diff --check
```

실제 이관 검증기는 복원된 DB에서 기존 루트 명령 `npm run migration:run`, `npm run migration:show`, `npm run migration:run`을 순서대로 실행했다. 마지막 실행은 추가 이관 없음으로 종료했다.

| 테스트 | 한글 설명 | 종류 | 최종 결과 |
|---|---|---|---|
| `policy-common-v1.spec.ts` | 분야·제목·조건 상태·값과 상태 일치 | 단위 | 33건 통과 |
| `common-policy-migration.integration.spec.ts` | 스냅샷 분리·승인 컬럼 대체·전체 롤백 | 실제 DB 통합 | 3건 통과 |
| API 전체 101개 파일 | 기존 수집·승인·읽기·인증·CLI·잠금과 신규 검증 | 단위·통합 | 최종 파일별 3,022건 통과 |
| `mvp4-common-storage.live.cjs` | 표준 CLI·운영 규모 이관·실제 HTTP·백업 복원 | 실제 흐름 | 6건 통과 |
| 타입 검사·API 빌드·JS 구문·공백 | 작업공간과 실행 산출물 | 정적·빌드 | 통과 |

- 정상 흐름: 승인 분류 일자리, 최신 원본 주거, 검수 당시 교육을 각각 EMPLOYMENT, HOUSING, EDUCATION으로 저장했다. 지원 대상은 승인 원문을 사용했다.
- 실패 흐름: 값 채우기 중 DB 트리거 오류로 모든 변경을 롤백했다. 잘못된 실제 쓰기 32종을 이관 DB와 재복원 DB에서 각각 거부했다.
- 경쟁 회귀: 원본 행 잠금, 일괄·개별 승인과 수집 경쟁, 실제 교착과 재시도 기대값을 유지했다.

초기 실패와 수정:

1. 첫 실제 흐름 검증의 이전 API가 호스트 네트워크에서 시작되지 않았다. 검증 DB와 API를 전용 Docker 네트워크로 연결하고 같은 백업에서 재실행했다.
2. 새 컬럼으로 SQL이 길어져 `pg_stat_activity.query`의 잘린 문자열에서 잠금 문구를 확인하지 못했다. 첫 전체 회귀를 중단하고 실제 `pg_locks`의 관계 잠금과 `pg_blocking_pids`를 확인하도록 수정했다. 수집한 전체 SQL에서 FOR UPDATE와 잠금 순서를 확인하는 검증은 유지했다.
3. 현재 엔티티를 과거 일부 Migration만 있는 스키마에 연결하던 회귀는 현행 전체 Migration으로 준비했다. 과거 Migration 자체의 검증은 당시 컬럼을 SQL로 읽고 쓰도록 분리했다. 기존 Migration 파일은 수정하지 않았다.
4. 임의 출처명은 두 허용 출처로 바꾸고, 공개본만 지우는 시험 준비에는 외래 키를 보존하는 DELETE를 사용했다. CHECK 시험 자료에 새 필수 컬럼을 추가했고 Migration 개수 기대값은 5로 갱신했다. 실제 기능 기대값과 데이터 보호 제약은 유지했다.

최종 근거 로그: `regression-final.log`(전체 최초 완주), `regression-recheck.log`(실패 6개 파일 포함 155건), `focused.log`(관련 163건), `compatibility.log`와 `storage-recheck.log`, `live-final.log`, `typecheck-delivery-final.log`, `build-final.log`.

## 4. DB 상태 변화

기존 컬럼 목록을 이관 전에 고정하고 그 컬럼만 조회해 전후를 비교했다. 실제 실행한 조회 (공개본은 최종 읽기에서 새 컬럼을 제외하는 방식으로도 재확인):

```sql
SELECT column_name FROM information_schema.columns
WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position;

SELECT count(*)::int AS count,
  md5(coalesce(string_agg(
    (to_jsonb(t)-ARRAY['target_text','categories','condition_states'])::text,
    '' ORDER BY id),'')) AS checksum
FROM policies t;

SELECT status,count(*)::int FROM policy_reviews GROUP BY status ORDER BY status;
SELECT * FROM ingestion_schedule_settings ORDER BY source;
SELECT last_value,is_called FROM migrations_id_seq;
```

이관 전 고정한 컬럼 목록으로 비교하는 구현은 실행기 `snapshot()`에 있다. 지역의 정렬 키는 `code`다. 신규 컬럼까지 포함한 전체 행 체크섬은 별도 `evidence.json.final`에 기록했다.

| 테이블 | 변경 전 → 후 행 수 | 기존 컬럼 체크섬 | 전후 결과 |
|---|---|---|---|
| `policies` | 3,391 → 3,391 | `d7d9c0762f507bbaff91f0ea090b2e8e` | 동일 |
| `source_policies` | 4,063 → 4,063 | `9c5423cbd40be55974b49b996bebafc8` | 동일 |
| `policy_reviews` | 1,716 → 1,716 | `c5767133edcabff67ca17a1759b02472` | 동일 |
| `ingestion_runs` | 2 → 2 | `e538c89c9f828e5e5e187b4a7894b2dc` | 동일 |
| `regions` | 537 → 537 | `9321528ac6944aff3cfb0c706feebd70` | 동일 |

| 새 저장값 | 변경 전 | 변경 후 |
|---|---|---|
| Migration 기록 | 4개 | 5개, 시퀀스 `last_value=5`, `is_called=true` |
| 공통 분야 | 컬럼 없음 | 공개 3,391행·원본 4,063행·검수 1,716행 각각 계산 |
| 탐지 제목·조건 상태 | 컬럼 없음 | 대상 행의 NULL 0건 |
| 중복 관계·그룹 | 테이블 없음 | 각각 0행 |
| 예약 설정 | 테이블 없음 | 두 출처 04:00, 비활성, revision 1 |
| 검수 상태 | 승인 249·대기 1,263·거절 2·대체 202 | 동일, 증가 0건 |

승인 컬럼 대체는 `schoolCd` 원문 키가 없는 공개본 2건이다. 승인 `school_codes`도 NULL이라 둘 모두 학력 UNKNOWN이다. 대상 UUID는 `2fc76baf-e293-48e0-a850-26a19cbcd25b`, `6206499e-4be5-4fbe-85ab-bc41111aea35`다. 조건별 UNKNOWN은 나이 1,045건, 취업 18건, 학력 4건, 지역 2건이며 서로 중복될 수 있다.

공개본 실제 SELECT 표본:

| `id` (공개 UUID) | `categories` (공통 분야) | `target_text` (지원 대상) | `condition_states` (조건 상태) |
|---|---|---|---|
| 0003e52c-3586-44ce-894c-cc28a0b52660 | `["PARTICIPATION"]` | NULL | `{"age":"UNKNOWN","job":"UNRESTRICTED","region":"KNOWN","school":"UNRESTRICTED"}` |
| 0063f309-1388-425b-876e-1c9c0a6a6d70 | `["WELFARE"]` | NULL | `{"age":"KNOWN","job":"UNRESTRICTED","region":"KNOWN","school":"UNRESTRICTED"}` |

최신 원본 실제 SELECT 표본:

| `id` (원본 UUID) | `categories` (공통 분야) | `normalized_title` (탐지 제목) | `duplicate_group_id` (소속 그룹) | `duplicate_hidden` (목록 숨김) |
|---|---|---|---|---|
| 00074159-c834-42e3-b167-9953d196647d | `["EMPLOYMENT"]` | 대학일자리플러스센터운영지원 | NULL | false |
| 000b448e-50c0-46d6-8a69-7f87aadf6b6a | `["EMPLOYMENT"]` | 청년성장프로젝트 | NULL | false |

검수 실제 SELECT 표본:

| `id` (후보 UUID) | `categories` (스냅샷 분야) | `status` (검수 상태) |
|---|---|---|
| 001659a1-3df9-4615-89bd-ed2105920ed1 | `["EMPLOYMENT"]` | PENDING |
| 00352808-48b6-488c-a1c0-eee04057622b | `["EMPLOYMENT"]` | SUPERSEDED |

예약 실제 SELECT 결과:

| `source` (출처) | `enabled` (활성 여부) | `hour` (시) | `minute` (분) | `revision` (버전) |
|---|---|---|---|---|
| gov24 | false | 4 | 0 | 1 |
| youthcenter | false | 4 | 0 | 1 |

실행 JSON은 아래 과거 결과를 포함해 전체 행이 동일하다:

```json
{
  "id": "39b4ca44-264e-4510-a633-3728eff2ee84",
  "source": "youthcenter",
  "status": "SUCCESS",
  "result": {
    "counts": {
      "NEW": 0,
      "CHANGED": 0,
      "MISSING": 66,
      "UNCHANGED": 3997
    },
    "reviewCreatedCount": 0,
    "reviewSupersededCount": 0,
    "publicViewUpdatedCount": 3329
  },
  "failures": []
}
```

관계·그룹은 본 이관 DB에서 0행이다. 백업 재복원 검증용 별도 DB에만 두 원본을 같은 그룹으로 넣고 새 정부24 실행을 추가했다. 해당 전체 행 SELECT 표본은 `evidence.json.samples.relations/groups`에 있다. 검증 후 표본 DB 두 개는 정리했다.

핵심 인덱스는 `(source, request_id) WHERE request_id IS NOT NULL` 유일성, `normalized_title`의 부분 B-tree·GIN trigram, 공통 분야 GIN, `(source, source_registered_at DESC NULLS LAST, external_id, id)`다. 기존 출처별 활성 실행·이력·성공 인덱스를 보존했고 전체 목록을 `evidence.json.indexes`에 기록했다.

백업 SHA-256:

| 파일 | SHA-256 |
|---|---|
| MVP3 `production.dump` | `57cad2c394b0225e0b46b2e1d00e2ec3fa9325a648f125cc6f3c5082318da57b` |
| 기존 `ingestion-logs.tar` | `83191f041abb913c60f7024c7bcf30960873066e8398f49faed921d340e0c8a9` |
| `migrated.dump` | `b7581024cc0eca4e0a144077ad8e2e6e0d2cf98a9d26df5c955bd9f6af3dbea2` |
| `with-new-records.dump` | `8d7d80633869fe0b2a1cb6d3a9123557867413e86c75d43b3f26c6df209b90fd` |

기존 로그 묶음은 수정하지 않았고 체크섬이 일치했다. 새 두 덤프는 최종 원시 근거 폴더에 보존했다.

## 5. 입출력 타입과 실제 예시

`policy-common-v1.ts`에서 가져온 정의:

```ts
export type PolicySource = 'youthcenter' | 'gov24';
export type ConditionState = 'KNOWN' | 'UNRESTRICTED' | 'UNKNOWN';
export type ConditionStates = Record<'age' | 'job' | 'school' | 'region', ConditionState>;
```

| 필드 | 타입 | 한글 설명 | 실제 값 예시 |
|---|---|---|---|
| `categories` | `CommonCategory[]` | 표 순서로 정렬한 중복 없는 분야 | `["PARTICIPATION"]` |
| `normalized_title` | `text` | NFKC·소문자·문자와 숫자로 정리한 탐지 제목 | `대학일자리플러스센터운영지원` |
| `condition_states.age` | `ConditionState` | 연령 판정 근거 상태 | `UNKNOWN` |
| `target_text` | `text / NULL` | 승인 데이터의 지원 대상 | `NULL` |

실제 공개 UUID `0003e52c-3586-44ce-894c-cc28a0b52660`의 원문 일부:

```json
{"lclsfNm":"참여･기반","sprtTrgtMinAge":"0","sprtTrgtMaxAge":"0"}
```

같은 행의 이관 출력 일부:

```json
{"categories":["PARTICIPATION"],"condition_states":{"age":"UNKNOWN","job":"UNRESTRICTED","region":"KNOWN","school":"UNRESTRICTED"}}
```

## 6. API 호출 결과

HTTP 동작 계약 변경은 해당 없음. 공용 실행 출처 타입은 두 출처를 표현하도록 확장했지만 공통 집계 응답과 새 출처 접수 연결은 다음 단계다.

회귀 확인은 실제 이전 API와 현재 API에 `POST /api/v1/policies/search`를 `{"page":1,"limit":50,"includeClosed":true,"sort":"newest"}`부터 마지막 페이지까지 보내고, 첫 5개 UUID의 `GET /api/v1/policies/:id`를 호출했다. 전부 200이고 전체 목록 3,391건의 응답과 상세 5건의 전체 응답이 전후 같았다. 새 오류 응답 계약은 추가하지 않았다.

## 7. 화면 확인

해당 없음. 웹 화면은 변경하지 않았다. 기존 프로젝트 웹·API·DB 컨테이너는 착수 때부터 중지 상태였으며 이를 시작하거나 대상 DB를 이관하지 않았다.

## 8. 남은 문제와 미검증 범위

- Step 1의 미해결 실패는 없다. 최종 이관 DB는 위 포트에서 유지하며 초기 조사·회귀 DB와 이전 검증 컨테이너는 정리했다.
- `normalized_title`의 NOT NULL은 Step 2 수집 쓰기 연결 후, `condition_states`의 NOT NULL은 Step 12 승인 연결 후 Step 18까지 적용한다. 현재 새 값이 없는 이전 쓰기도 작동하도록 NULL을 허용한다.
- 조회수 컬럼·인덱스·갱신 경로는 Step 18까지 단계적으로 제거한다. 과거 원문·스냅샷과 실행 JSON은 계속 보존한다.
- 첫 중복 후보 생성은 Step 4다. 이번 이관은 내용 검수 후보와 중복 관계를 만들지 않았다.
- 실제 외부 API 신규 수집과 정부24 접수·정규화, 공통 집계 API, 예약 전환 및 대상 환경 적용은 후속 Step 범위라 수행하지 않았다.
- 공통 값 계산의 새 버전이 필요하면 기존 `policy-common-v1.ts`와 이 Migration의 결과를 바꾸지 말고 새 버전·필요한 추가 이관으로 연결해야 한다.
- 새 패키지·기존 Migration·환경 파일·제품 기능 정책 변경은 없다. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `feat(mvp4-step1): 공통 저장 구조와 스냅샷별 공통 값 이관`
