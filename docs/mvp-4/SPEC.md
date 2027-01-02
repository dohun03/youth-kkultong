# 청년꿀통(youth-kkultong) SPEC — MVP4 v0.5

> 저장 위치 `docs/mvp-4/SPEC.md`
>
> 기준 PRD v0.15 · ARCHITECTURE v0.10 · 2026-12-07
>
> 상태 구현 명세. 구현과 인수 검증은 MVP4 PLAN에서 진행한다.

## 목차

1. [기능과 처리 순서](#1-기능과-처리-순서)
2. [DB 스키마와 이관](#2-db-스키마와-이관)
3. [정부24 수집과 필드 매핑](#3-정부24-수집과-필드-매핑)
4. [원본 변경·누락·품질 판정](#4-원본-변경누락품질-판정)
5. [중복 탐지와 관리](#5-중복-탐지와-관리)
6. [탐색·매칭·공개 UI](#6-탐색매칭공개-ui)
7. [API와 관리자 UI](#7-api와-관리자-ui)
8. [실행·예약·장애 복구](#8-실행예약장애-복구)
9. [검증 시나리오](#9-검증-시나리오)

## 1. 기능과 처리 순서

수집 출처는 온통청년(`youthcenter`)과 정부24(`gov24`)다. 승인된 정책은 각 공개 UUID로 조회한다. 목록에서는 5.2절에 따라 승인된 대표 버전으로 전환한다.

관리자는 신청 대상·선정 기준·지원 내용을 검토해 **청년이 신청할 수 있거나 직접 혜택을 받을 수 있는 정책**을 공개한다. 개별 승인과 일괄 승인에는 각 정책이 이 기준을 충족한다는 판단이 포함된다. 청년 전용이 아니어도 국민내일배움카드나 청년 고용 지원처럼 기준을 충족하면 된다. 제목, 일률적인 나이 범위, 신청 주체는 각각 단독 근거로 삼지 않는다. 근거가 부족하면 대기, 범위 밖이면 사유를 남기고 거절한다. 변경본 승인 전까지 기존 공개본을 유지한다. [PRD 7장](../PRD.md#7-수집-및-데이터-처리) · [통합 비교 5장](../api-research/mvp4/COMPARISON-RESULT.md#5-청년-전용청년-신청-가능-정책의-수집과-공개-범위)

```mermaid
flowchart LR
    Y["온통청년"] --> V["출처별 전체 수집·검증"]
    G["정부24"] --> V
    V --> T["저장 트랜잭션 · 원본·검수·중복·실행 증거"]
    T --> R["관리자 중복 판단·내용 검수"]
    R --> P["공개본"]
    P --> S["대표 선정 → 검색·필터 → 매칭·정렬 → 페이지"]
```

유지할 계약은 [공개 조회·조건 코드](../mvp-1/SPEC.md), [인증·원본·검수](../mvp-2/SPEC.md), [일괄 검수·실행 관리](../mvp-3/SPEC.md)에 있다. `PoliciesModule`은 검수와 공개를 담당하며, 수집과 승인은 출처별 검증·변환·해시 함수를 공유한다. [모듈 배치](../ARCHITECTURE.md) · [MVP3 구현](../mvp-3/SUMMARY.md) · [MVP3 전환 검증](../mvp-3/reports/step-35.md)

## 2. DB 스키마와 이관

### 2.1 기존 테이블 변경분

| 테이블 | 구분·컬럼 | 저장하는 값 | 제약·인덱스 |
| --- | --- | --- | --- |
| `policies` | 추가 · `target_text text NULL` | 지원 대상 설명. 공통 값이 없으면 NULL | `(source, external_id) UNIQUE`, 공개 UUID·등록일 인덱스 유지 |
| `policies` | 추가 · `categories text[] NOT NULL DEFAULT '{}'` | 검색·필터에 쓰는 공통 분야 코드 목록. 분야가 없으면 빈 배열 | 분야 GIN 및 `(source, source_registered_at DESC NULLS LAST, external_id, id)` 인덱스 추가 |
| `policies` | 추가 · `condition_states jsonb NOT NULL` | 나이·취업·학력·지역별로 조건을 판정할 수 있는지 기록 | 네 키와 값의 자료형·허용 코드 검사 |
| `source_policies` | 추가 · `normalized_title text NOT NULL` | 대소문자·구두점 등을 정리한 중복 비교용 제목 | 비어 있지 않은 행에 B-tree와 `gin_trgm_ops` GIN 추가 |
| `source_policies` | 추가 · `categories text[] NOT NULL DEFAULT '{}'` | 최신 원본에서 계산한 공통 분야 코드 목록 | 식별자 유일성·원본·해시·누락 제약과 누락 목록 인덱스 유지 |
| `source_policies` | 추가 · `duplicate_group_id uuid NULL` | 소속 확정 그룹 ID. 미소속이면 NULL | `policy_duplicate_groups.id` 외래 키(`ON DELETE RESTRICT`), `(duplicate_group_id, id) UNIQUE` |
| `source_policies` | 추가 · `duplicate_hidden boolean NOT NULL DEFAULT false` | 중복 그룹으로 인해 목록에서 숨긴 상태 | 미소속 원본은 false |
| `policy_reviews` | 추가 · `categories text[] NOT NULL DEFAULT '{}'` | 검수 당시 변경 스냅샷에서 계산한 공통 분야 코드 목록 | 분야 GIN 추가. 스냅샷·해시·공개 기준본 FK, 원본별 대기 1건과 거절·이력 제약 유지 |
| `regions` | 유지 · 기존 지역 코드·부모·폐지 상태 | 각 지역의 식별 코드, 상위 행정구역, 현재 쓰는 코드인지 여부 | 기존 제약·시드 유지 |
| `ingestion_runs` | 기존 `source`·`result`·`failures`의 검증 변경 | 출처, 반영이 확인된 집계, 실패 단계·사유 | 두 출처 허용. `request_id`가 있는 행의 `(source, request_id)`는 고유. 출처별 활성 실행 1건과 이력·성공 인덱스 유지. 집계 형식은 8.2절 |

`source`는 수집 출처, `external_id`는 그 출처의 정책 ID, `request_id`는 웹 수집 요청을 다시 찾거나 중복 접수를 막는 ID다. `source_registered_at`은 출처의 최초 등록 시각이다. 원본 등록·수정 시각은 `timestamp without time zone`으로 비교하고 실행·감사 시각은 `timestamptz`로 저장한다. `view_count`(조회수) 컬럼과 관련 인덱스·CHECK는 제거한다. 원본·해시·시각 제약은 유지한다.

`condition_states`의 키는 `age`(나이), `job`(취업), `school`(학력), `region`(지역)이다. 각 값은 `KNOWN`(판정할 근거가 있음), `UNRESTRICTED`(제한 없음이 확인됨), `UNKNOWN`(근거가 부족하거나 충돌해 확인 필요) 중 하나다. 분야 배열에는 허용 코드만 담고 NULL 원소를 금지한다. 변환·승인 함수는 분야 중복·순서와 상태별 조건값을 검증한다.

### 2.2 중복 후보와 확정 그룹

`policy_duplicate_relations`는 두 원본 사이의 후보 근거와 검수 판단을 저장한다.

| 컬럼 | 의미 | 자료형·제약 |
| --- | --- | --- |
| `id` | 중복 관계 한 건의 내부 ID | UUID 기본 키 |
| `left_source_policy_id` · `right_source_policy_id` | 비교하는 두 원본 ID. UUID 순서로 양쪽을 고정한다 | UUID 필수, 각각 `source_policies.id` 외래 키(`ON DELETE RESTRICT`), `left < right`, 두 컬럼 조합 고유 |
| `decision` | 관리자 판단. 값별 의미는 아래 표 참고 | `varchar(16) NOT NULL` |
| `is_candidate` | 현재 근거로 이 쌍을 중복 후보로 보는지 여부 | `boolean NOT NULL` |
| `needs_review` | 관리자가 현재 근거로 판단하거나 다시 검토해야 하는지 여부 | `boolean NOT NULL` |
| `evidence` | 왜 후보가 됐는지 설명하는 자료. 규칙 버전·근거 코드·제목 점수·양쪽 증거 해시 및 기관·범위·기간 비교 결과 | `JSONB` 객체, 필수 |
| `revision` | 화면이 읽은 관계 버전. 후보 근거·판단·재검수 상태가 바뀌면 증가 | `integer NOT NULL`, 기본값 1, 양의 정수 |
| `history` | 판단, 자동 재검수, 병합과 해제를 시간 순으로 보관 | `JSONB` 배열, 필수, 기본값 `[]` |
| `created_at` · `updated_at` | 관계 최초 생성 시각과 마지막 변경 시각 | `timestamptz NOT NULL` |

| `decision` 값 | 의미 |
| --- | --- |
| `UNDECIDED` | 아직 같은 정책인지 판단하지 않았다. 후보 근거가 남으면 검수한다. |
| `SAME` | 관리자가 직접 동일로 확정했거나 그룹 병합으로 동일 판정이 적용됐다. |
| `DISTINCT` | 관리자가 별개 정책으로 판단했다. |
| `UNLINKED` | 관리자가 확정 그룹에서 구성원 연결을 해제해 남은 관계 기록이다. |

양 끝 ID·상태에 B-tree를 둔다. `UNDECIDED`의 `needs_review`는 `is_candidate`와 같다. 판단 전 근거를 잃으면 비활성으로 두고, 이후 수집에서 후보 근거가 생기면 다시 대기로 전환한다. 이력의 `action`은 작업, `at`은 시각, `actor`는 작업자(시스템은 NULL), `reason`은 사유, `before/after`는 변경 전후 값, `evidence`는 당시 근거다. `GROUP_MERGE`에는 병합을 일으킨 직접 판단 쌍의 ID를 `relationId`로 남긴다.

**`policy_duplicate_groups`**는 동일 정책으로 확정한 그룹이다.

| 컬럼 | 의미 | 자료형·제약 |
| --- | --- | --- |
| `id` | 그룹의 내부 ID | UUID 기본 키 |
| `status` | `ACTIVE`는 구성원 두 건 이상인 활성 그룹. `CLOSED`는 구성원이 없고 이력만 남은 종료 그룹 | `varchar(16) NOT NULL`, `ACTIVE/CLOSED` |
| `representative_source_policy_id` | 관리자가 대표로 선택한 원본의 ID | UUID, 활성은 필수·종료는 NULL |
| `pending_representative_content_hash` | 목록 전환을 기다리는 대표 버전의 내용 해시 | `char(64)`, 승인 대기일 때만 값이 있고 전환·그룹 종료 시 NULL |
| `revision` | 관리자 요청이 최신 그룹을 기준으로 하는지 확인하는 버전 | `integer NOT NULL`, 기본값 1, 양의 정수 |
| `history` | 대표·구성원 변경 전후, 일시, 관리자, 사유 | `JSONB` 배열, 필수, 기본값 `[]` |
| `created_at` · `updated_at` | 그룹 생성 시각과 마지막 변경 시각 | `timestamptz NOT NULL` |

구성원은 `source_policies.duplicate_group_id`로 조회한다. 그룹의 `(id, representative_source_policy_id)`는 원본의 `(duplicate_group_id, id)`를 참조해 대표가 같은 그룹에 속하는지 커밋 시 검사한다(`ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`). 그룹별 구성원 수는 8.1절의 잠금 안에서 검사한다.

### 2.3 `ingestion_schedule_settings`

| 컬럼 | 어떤 값을 저장하나 | 자료형·제약 |
| --- | --- | --- |
| `source` | `youthcenter`(온통청년) 또는 `gov24`(정부24). 출처마다 예약 설정 한 건을 둔다. | `varchar(32)` 기본 키 |
| `enabled` | `true`이면 매일 예약 실행, `false`이면 자동 실행을 끈다. | `boolean NOT NULL` |
| `hour` | 한국 시간 기준 실행할 시. 예를 들어 `4`는 오전 4시다. | `smallint NOT NULL`, 0~23 |
| `minute` | 해당 시각의 분. `hour=4`, `minute=30`이면 04:30이다. | `smallint NOT NULL`, 0~59 |
| `revision` | 예약 설정의 버전. 변경 요청이 현재 설정을 기준으로 하는지 확인한다. | `integer NOT NULL`, 기본값 1, 양의 정수 |
| `updated_at` | 설정을 마지막으로 변경한 시각 | `timestamptz NOT NULL` |
| `updated_by` | 설정을 마지막으로 변경한 관리자. 이관으로 생성한 행처럼 기록할 관리자가 없으면 NULL | `varchar(64)`, NULL 허용 |

`enabled`는 DB에 저장한 설정이다. API의 `runtimeState`는 실제 예약 등록 상태로, `REGISTERED`는 등록 완료, `DISABLED`는 비활성, `UNVERIFIED`는 등록 여부를 확인하지 못한 상태다. 등록 여부가 불확실할 때도 저장된 설정은 조회할 수 있다. [8.3 예약 설정과 전환](#83-예약-설정과-전환)

### 2.4 전환과 데이터 보존

1. API·예약·CLI 쓰기를 중지하고 활성 실행의 잠금·종료 증거를 확인한다. DB 덤프·수집 로그 묶음과 체크섬을 보관하고 별도 PostgreSQL 17 DB에 복원한다. [MVP3 운영 안내](../mvp-3/OPERATIONS.md)
2. 새 TypeORM 마이그레이션으로 `pg_trgm` 설치, 스키마 변경과 집계 검증 함수 교체를 적용한다. 기존 실행의 JSONB는 그대로 보존한다. `synchronize=false`를 유지하며 검사 실패 시 전환을 중단한다.
3. 공통 분야는 공개본·원본·후보 각각의 스냅샷으로 채운다. 공개본의 지원 대상·조건 상태도 승인 데이터에서 계산한다. 원본 키가 부족하면 승인 컬럼을 사용하거나 확인 필요로 두고 건수를 보고한다. 현행 원본으로 탐지 제목과 첫 중복 후보 쌍을 만든다. 후보는 `UNDECIDED`로 두고 확정 그룹은 만들지 않는다. 기존 공개 노출과 검수 상태를 유지한다.
4. 공개 UUID·본문·링크·날짜, `raw_json/raw_snapshot/base_raw_snapshot`과 그 안의 `inqCnt`, 해시·후보 ID·검수 이력·연속 누락·실행 JSONB·로그를 보존한다. 이관에서 대기 검수나 승인 이력을 생성하지 않는다.
5. API·웹·CLI를 함께 활성화한다. 전환에 실패하면 이전 프로그램과 전환 직전의 검증한 DB 백업으로 돌아간다. MVP4 쓰기가 시작됐다면 되돌리기 직전 DB와 로그도 보관한다. 복원 시점을 관리자에게 알리고 이후 작업 중 필요한 건은 관리자가 다시 처리한다. 이후 백업에 관계와 예약 설정을 포함한다.

## 3. 정부24 수집과 필드 매핑

### 3.1 외부 요청·페이지 검증·결합

`GET https://api.odcloud.kr/api/gov24/v3/{serviceList,serviceDetail,supportConditions}`에 `Authorization: Infuser <GOV24_API_KEY>`를 사용한다. 키는 trim 후 퍼센트 인코딩된 경우만 한 번 디코딩한다. 빈 키·개행·디코딩 오류는 호출 전에 실패 처리한다. `page=1..N`, `perPage=1000`, `returnType=JSON`으로 기능과 페이지를 순차 호출한다. 필터는 보내지 않는다. 인증 정보 보호는 8.2절.

| 검사 | 수용 기준 |
| --- | --- |
| HTTP와 JSON | HTTP 200, 파싱 가능한 객체, `data`는 객체 배열. JSON 오류 봉투와 HTML/XML, 정상 카운트 없는 200도 실패 |
| 봉투 | `page/perPage`는 요청값, `totalCount/matchCount/currentCount`는 음이 아닌 안전 정수. 필터 없는 기능마다 `totalCount=matchCount`이고 첫 페이지의 총계가 끝까지 일정. `currentCount=data.length=min(perPage,max(0,totalCount-offset))` |
| 페이지 | 기능별 첫 페이지로 총계·예상 호출량을 산정하고 `ceil(totalCount/1000)`까지 순회. 이후 빈 페이지 한 번과 첫 페이지 재조회 한 번으로 수량·스냅샷을 확인 |
| 행·ID | `서비스ID`는 공백 없는 영숫자 1~64자. 대소문자·선행 0을 보존한다. 기능별 ID 중복·누락과 목록 제목의 누락·자료형 오류·공백은 전체 실패 |
| 종료·결합 | 세 고유 ID 집합과 집계가 동일해야 한다. `서비스ID`로 한 건씩 결합하며 `{ serviceList, serviceDetail, supportConditions }`에 각 행을 저장한다. 원본 카운트와 대상 집합이 비정상적으로 0건이면 반영하지 않는다 |
| 첫 페이지 재조회 | 조회수를 제외한 ID 순서·봉투·행 내용이 같아야 한다. 이후 페이지까지 동시 스냅샷을 보장하는 API는 아니다 |
| 옵션 값 | null·누락·자료형 오류는 원본 상태를 보존하고 4.3절 기준으로 경고한다 |

요청 제한은 **건당 30초**, 직전 시도 종료 후 **최소 3초**다. 시간 초과·일시 네트워크 오류·HTTP 5xx만 최초 포함 **3회**까지 시도한다. 재시도 간격은 3초·6초와 유효한 `Retry-After` 중 큰 값이다. `Retry-After`가 60초를 넘거나 401/403·22/23·429·요청/스키마 오류가 나면 종료한다. 실행 상한 **60회**(실패 포함)·**15분**을 지킨다. 첫 페이지들로 남은 호출량을 계산해 한도가 부족하면 실패 처리한다. 실측 한 회는 `3 × (11+1+1)=39회`다. 실제 계정 한도·리셋을 확인한 뒤 활성화한다. 매 실행 전수를 수집해야 목록 수정일에 반영되지 않는 상세·조건 변경과 누락을 찾을 수 있다. [정부24 실측](../api-research/mvp4/GOV24-RESULT.md)

### 3.2 공통 정규화

- 표시 문자열은 trim하고 공백뿐이면 NULL로 둔다. 잘못된 옵션 값도 파생값은 NULL로 두고 4.3절의 경고를 남긴다.
- `L/D/C`는 목록/상세/지원조건이다. `D → L`은 유효한 상세값 우선, 없으면 목록값을 뜻한다.
- 링크는 유효 호스트의 단일 절대 HTTP(S) URL이어야 한다. 자격 증명·제어문자, 스킴 보충, 링크 추출·접속·리다이렉트 확인은 허용하지 않는다. 같은 URL은 신청 역할을 우선한다. 출처 상세 링크는 출처 역할을 유지한다.
- 온통청년은 `lclsfNm`을 쉼표로 나누고 `･/・`를 `·`로 통일해 매핑한다. `mclsfNm`은 원분류로 보존한다. 정부24는 `서비스분야`를 매핑한다. 중복을 제거하고 표 순서를 따르며, 미등록 분류는 원문·경고와 함께 `OTHER`, 빈 분류는 빈 배열로 둔다.

| 공통 코드 · 표시명 | 온통청년 대분류 | 정부24 |
| --- | --- | --- |
| `EMPLOYMENT` · 일자리·창업 | 일자리 | 고용·창업 |
| `HOUSING` · 주거·자립 | 주거 | 주거·자립 |
| `EDUCATION` · 교육·보육 | 교육, 교육·직업훈련 | 보육·교육 |
| `WELFARE` · 생활·복지 | 복지문화, 복지·문화, 금융·복지·문화 | 생활안정, 보호·돌봄, 임신·출산 |
| `CULTURE_ENVIRONMENT` · 문화·환경 |  | 문화·환경 |
| `HEALTH` · 보건·의료 |  | 보건·의료 |
| `PARTICIPATION` · 참여·권리 | 참여권리, 참여·권리, 참여·기반 |  |
| `ADMIN_SAFETY` · 행정·안전 |  | 행정·안전 |
| `AGRICULTURE` · 농림축산어업 |  | 농림축산어업 |
| `OTHER` · 기타 | 그 외 원분류 | 그 외 원분류 |

온통청년 `target_text`는 `addAplyQlfcCndCn`이다. 추가 자격·참여 제한은 유지하고 같은 문장은 상세에서 한 번만 표시한다. 나머지 온통청년 매핑은 `transformYouthCenterPolicy`를 따른다. [MVP1 SPEC 2·5장](../mvp-1/SPEC.md) · [정부24 필드 분석](../api-research/mvp4/gov24/FIELD-ANALYSIS.md) · [통합 비교 3장](../api-research/mvp4/COMPARISON-RESULT.md#3-공통-스키마-매핑-후보)

### 3.3 `serviceList` 22개 필드

| 원본 필드 | 정규화·표시·사용 | 중요도 |
| --- | --- | --- |
| `서비스ID` | `external_id`, 세 기능 조인 키 | 중요 |
| `서비스명` | `title`, 원제목과 탐지용 정규화 제목 | 일반 |
| `서비스목적요약` | `description`의 1순위, 카드 요약·키워드 검색 | 일반 |
| `서비스분야` | `category` 원분류와 `categories`, `subcategory`는 NULL | 일반 |
| `사용자구분` | `\|\|`로 구분해 상세의 신청 주체 설명에 표시 | 중요 |
| `지원대상` | `target_text` 목록 대체값 | 중요 |
| `선정기준` | 상세의 선정 기준 대체값, 자격 검토 근거 | 중요 |
| `지원내용` | `benefit_text` 목록 대체값 | 중요 |
| `지원유형` | `\|\|`로 구분, 목록 토큰 우선 후 상세 신규 토큰을 합쳐 상세에 표시 | 중요 |
| `신청기한` | `application_period_raw` 목록 우선, 상세 대체 | 중요 |
| `신청기한유형` | `application_period_code` 목록 우선, 상세 대체 | 중요 |
| `신청방법` | 상세에서 신청 경로 분류로 표시, 절차가 비면 대체값 | 중요 |
| `상세조회URL` | `reference_url_1`, 출처 상세·중복 ID 참조. 두 번째 참고 링크는 NULL | 일반 |
| `소관기관명` | 기관 표시 목록 우선, 중복 증거 | 일반 |
| `소관기관유형` | 상세의 기관 유형, 중복 비교 보조 | 일반 |
| `소관기관코드` | 기관 식별 원본과 중복 비교 보조 | 일반 |
| `부서명` | 상세의 담당 부서 | 일반 |
| `전화문의` | 상세 문의처 대체값 | 일반 |
| `접수기관` | 상세 접수기관 대체값 | 중요 |
| `등록일시` | `source_registered_at`, `YYYYMMDDHHmmss` 달력 검증 | 경미 |
| `수정일시` | `source_modified_at`, 같은 형식 검증 | 경미 |
| `조회수` | 원본과 과거 스냅샷에 보존 | 제외 |

### 3.4 `serviceDetail` 21개 필드

| 원본 필드 | 정규화·표시·사용 | 중요도 |
| --- | --- | --- |
| `서비스ID` | 조인 키 검증 | 중요 |
| `서비스명` | 목록 제목과 상충 여부 확인 | 일반 |
| `서비스목적` | `description` 대체와 상세 목적 표시. 요약과 같으면 한 번 표시 | 일반 |
| `지원대상` | `target_text` 1순위, 상세의 자격 원문 | 중요 |
| `선정기준` | 선정 기준 상세 1순위 | 중요 |
| `지원내용` | `benefit_text` 1순위 | 중요 |
| `지원유형` | 목록 유형에 상세에서만 나타난 토큰 추가 | 중요 |
| `신청기한` | 기간 원문 대체·상충 확인 | 중요 |
| `신청기한유형` | 기간 코드 대체·상충 확인 | 중요 |
| `신청방법` | 상세 절차의 1순위 | 중요 |
| `온라인신청사이트URL` | `apply_url`, 온라인 신청 역할 | 중요 |
| `접수기관명` | 접수기관 1순위 | 중요 |
| `문의처` | 문의 1순위 | 일반 |
| `소관기관명` | 소관기관 대체·상충 확인 | 일반 |
| `구비서류` | 상세 제출 서류 | 중요 |
| `공무원확인구비서류` | 공무원 확인용 서류 | 중요 |
| `본인확인필요구비서류` | 본인 확인용 서류 | 중요 |
| `법령` | 상세 법적 근거 원문 | 중요 |
| `자치법규` | 상세 자치법규 원문 | 중요 |
| `행정규칙` | 상세 행정규칙 원문 | 중요 |
| `수정일시` | `YYYY-MM-DD` 원본 보존, 목록 수정일의 날짜 부분과 대조 | 경미 |

### 3.5 `supportConditions` 50개 필드

| 원본 필드 | 값·사용 | 중요도 |
| --- | --- | --- |
| `서비스ID` | 조인 키 검증 | 중요 |
| `서비스명` | 목록 제목과 상충 여부 확인 | 일반 |
| `JA0110`, `JA0111` | 시작/종료 나이. 정수 원본, 공통 연령 판정은 6.3절 | 중요 |
| `JA0101`, `JA0102` | 남성/여성 | 중요 |
| `JA0201`, `JA0202`, `JA0203`, `JA0204`, `JA0205` | 중위소득 0~50%, 51~75%, 76~100%, 101~200%, 200% 초과 | 중요 |
| `JA0301`, `JA0302`, `JA0303` | 예비부모·난임, 임산부, 출산·입양 | 중요 |
| `JA0313`, `JA0314`, `JA0315`, `JA0316` | 농업인, 어업인, 축산업인, 임업인 | 중요 |
| `JA0317`, `JA0318`, `JA0319`, `JA0320` | 초등·중등·고등·대학/대학원 재학 분류 | 중요 |
| `JA0322` | 개인 분류 해당사항 없음 | 중요 |
| `JA0326`, `JA0327` | 근로자·직장인, 구직자·실업자 | 중요 |
| `JA0328`, `JA0329`, `JA0330` | 장애인, 국가보훈대상자, 질병·질환자 | 중요 |
| `JA0401`, `JA0402`, `JA0403`, `JA0404` | 다문화가족, 북한이탈주민, 한부모·조손, 1인가구 | 중요 |
| `JA0410`, `JA0411`, `JA0412`, `JA0413`, `JA0414` | 가구 분류 해당사항 없음, 다자녀, 무주택, 신규전입, 확대가족 | 중요 |
| `JA1101`, `JA1102`, `JA1103` | 예비창업, 영업 중, 생계곤란·폐업예정 | 중요 |
| `JA1201`, `JA1202`, `JA1299` | 사업자 업종 음식점, 제조, 기타 | 중요 |
| `JA2101`, `JA2102`, `JA2103` | 중소기업, 사회복지시설, 기관·단체 | 중요 |
| `JA2201`, `JA2202`, `JA2203`, `JA2299` | 기관 업종 제조, 농림어업, 정보통신, 기타 | 중요 |

46개 JA 플래그는 관리자에게 공식 항목명·코드·값으로 표시한다. `Y`/null의 의미가 확인되기 전에는 자격 코드·점수·제외에 쓰지 않는다. 정부24의 `job_codes/school_codes/region_codes/extra_qualification/participation_restriction`은 NULL이다. 사용자에게는 지원대상·선정기준 원문을 제공한다. [정부24 실측 6~10장](../api-research/mvp4/GOV24-RESULT.md)

## 4. 원본 변경·누락·품질 판정

### 4.1 해시와 검수 후보

| 출처 | SHA-256(내용 지문) 입력 | 중요도 계산 경로 |
| --- | --- | --- |
| 온통청년 | 현재 `createYouthCenterPolicyContentHash` 그대로. 원본의 최상위 `inqCnt`만 제외 | 기존 `calculatePolicyFieldDiff`와 [MVP3 SPEC 2.2절의 60개 필드 등급](../mvp-3/SPEC.md#22-전체-원본-필드-매핑) |
| 정부24 | `{serviceList,serviceDetail,supportConditions}`, `serviceList.조회수`만 제외 | `serviceList.필드` · `serviceDetail.필드` · `supportConditions.필드` 단위의 차이와 3.3~3.5절 등급. 새 기능 밖 최상위 키도 차이로 계산 |

객체 키는 재귀 정렬한다. 배열 순서, 문자열 공백, JSON 자료형과 키 부재/null/빈 문자열/0을 구분해 UTF-8로 해시한다. 온통청년 해시는 저장값과 동일해야 한다. 중요도는 **후보 생성 당시 기준본과 변경본**의 최고 변경 등급이다. 미분류 필드의 추가·삭제·변경은 중요로 처리하고 경로를 반환한다. 신규는 NULL이다. 손상됐거나 유효 차이가 없는 변경 후보는 중요 및 `INVALID_REVIEW_SNAPSHOT`으로 표시한다.

`(source, external_id)`로 같은 정책의 **직전 수집 원본**을 찾는다. 원본이 없으면 신규, 해시가 다르면 변경, 같으면 동일이다. 해시가 같아도 조회수가 바뀐 최신 원문을 저장하며 승인 스냅샷은 보존한다. 이후 같은 정책의 **현재 공개 해시와 과거 거절 해시**로 내용 검수 후보 생성을 판단한다. 둘 중 하나와 같으면 후보를 만들지 않는다. 변경본·기준본이 같은 대기는 유지하고 달라진 대기는 사유와 함께 `SUPERSEDED`로 닫는다. 필요한 최신 후보만 한 건 만든다. 앞선 승인·대체 이력은 후보 생성을 막지 않는다. 승인·거절 시 두 해시와 공개 UUID를 재검증한다. [MVP2 SPEC 6장](../mvp-2/SPEC.md#6-검수-상태와-공개-규칙)

### 4.2 누락

성공한 전수 수집에서 **해당 출처만** 비교한다. 이번에 없는 행은 `MISSING`으로 기록하고 누락 횟수 +1, 마지막 관측 시각·검수·공개·대표는 유지한다. 재등장하면 누락을 0으로 돌리고 해시를 비교한다. 실패·중단·불명 실행은 8.2절 증거로 확인해 중복 반영을 방지한다. 신규+변경+동일은 수집 ID 수, 누락은 이번에 관측하지 못한 해당 출처의 행 수다.

### 4.3 품질 경고

경고 형식은 `{code,fields:string[],message}`다. 필드 경로는 4.1절을 따르고 코드·필드순으로 정렬해 중복을 제거한다. 목록과 상세는 후보 스냅샷을 같은 함수로 검사한다. 상세의 최신 원본은 별도로 검사한다.

| 코드 | 발생 조건과 동작 |
| --- | --- |
| `MISSING_VALUE` | 공통 소개·지원내용·대상 또는 정부24 상세 제목 등 핵심 표시값에 대체값까지 없음. 없음을 표시. 정부24 선정기준 등 선택 원문이 비어 있는 경우는 그 자체로 경고하지 않음 |
| `INVALID_VALUE` | 알려진 옵션 필드의 자료형·코드·연령 범위·시각 오류. 해당 파생값과 판정을 제한하고 원문 표시 |
| `CONFLICTING_VALUE` | 정부24 세 제목·공통 대상/선정/지원·기간 코드/원문·소관기관·등록/수정 순서·목록/상세 수정일 날짜 또는 원문과 구조화 자격이 실질적으로 상충. 대상·자격은 확인 필요, 기간 상충은 명시적 마감을 제외하고 `UNKNOWN`. 두 원문을 비교 표시 |
| `APPLICATION_PERIOD_REVIEW` | 6.2절의 불완전·역전·상대 날짜, 기관별 상이, 복수 회차, 코드와 원문 충돌 |
| `INVALID_LINK` | 비어 있지 않으나 안전한 링크 파싱에 실패. 버튼을 만들지 않고 원문을 관리자에게 표시 |
| `NO_LINK` | 유효한 신청·참고·출처 상세 URL이 모두 비어 있음 |
| `UNMAPPED_CATEGORY` | 비어 있지 않은 원분류가 공통 교차표 밖의 값 |

공백·개행만 다른 값, 목록/상세의 신청방법·지원유형 차이, 같은 날짜의 수정시각 정밀도 차이는 상충에서 제외한다. JA의 `Y`/null은 해석 안내로 표시하고 미등록 코드나 자료형 오류는 경고한다. 일반 경고가 있어도 무결성·최신성·중복 조건을 충족하면 승인할 수 있다.

## 5. 중복 탐지와 관리

### 5.1 후보 탐지

제목은 NFKC → 소문자 → 유니코드 문자·숫자만 남기는 순서로 정규화한다. 괄호 안의 단어·지역·연도·회차는 남긴다. 동일 비교는 B-tree, 유사도는 `pg_trgm`의 `similarity`와 GIN `%`를 사용한다. 후보 쿼리는 `SET LOCAL pg_trgm.similarity_threshold = 0.50`, 최종 판정은 표의 기준 이상이다.

| 후보 코드 | 판정 |
| --- | --- |
| `CROSS_SOURCE_ID` | 온통청년의 신청·참고 링크가 실제 정부24 `서비스ID`를 가리킴. 허용 위치는 `www.gov.kr/portal/rcvfvrSvc/dtlEx/{ID}` 또는 `plus.gov.kr/portal/benefitV2/benefitTotalSrvcList/benefitSrvcDtl?svcId={ID}`. 중복 `svcId`와 경로/쿼리의 상충은 배제한다. 정부24 링크에 임의 문자열로 적힌 온통청년 번호나 출처 간 단순 ID 동일은 근거로 사용하지 않는다 |
| `POLICY_URL` | 두 원본이 위 형식의 동일한 정부24 상세 URL을 참조하면 해당 서비스의 수집 여부와 관계없이 인정한다. HTTP(S) 주소의 호스트 소문자·기본 포트·쿼리 순서를 정리하고 fragment를 뺀다. 스킴·경로·ID 값은 보존한다. 포털·홈페이지·공용 신청 주소는 제외한다 |
| `EXACT_TITLE` | 정규화 제목이 비지 않고 같음. 출처가 다르면 후보. 같은 출처는 기관 일치·지원내용 일치 중 하나 또는 위 강한 근거가 추가로 필요 |
| `TITLE_SIMILAR` | 출처가 다르고 점수 ≥0.70, 또는 점수 ≥0.50이면서 위 보조 증거가 있음. 같은 출처는 점수 ≥0.80과 위 보조 증거가 모두 있어야 함 |

보조 증거는 **기관명 또는 지원내용 일치**다. 기관명은 양쪽 값이 있어야 하며 제목과 같은 방식으로 정규화한다. 온통청년은 주관기관명 우선, 없으면 운영기관명, 정부24는 소관기관명을 쓴다. 지원내용은 NFKC·공백 접기 후 20자 이상이고 완전 동일해야 한다. 기관·지원·연령·기간·대상·현행 지역·제목의 연도/회차 차이는 관리자 비교용이다. 탐지 대상은 최근 관측한 원본과 공개본 또는 대기 검수 후보가 있는 누락 원본이다. 누락 원본은 마지막 정상 수집본으로 비교한다.

내용 검수 후보를 정한 뒤 **서로 다른 원본 UUID끼리** 비교한다. 같은 `(source, external_id)`의 수집본과 공개본은 하나의 정책으로 본다. 최초 이관은 전체 원본에서 시작한다. 수집 때는 새로 들어왔거나 중복 판단에 쓰는 값이 바뀐 원본, 처음 누락됐거나 다시 수집된 원본을 고른다. 첫 정부24 수집에서는 정부24 원본 전체가 신규에 해당한다.

선택한 원본마다 저장된 전체 원본에서 비교 상대를 찾고 기존 관계도 다시 확인한다. 변경되지 않은 원본도 비교 상대가 된다. 각 쌍은 두 원본의 정보만으로 판정하며, UUID 순서로 한 행에 근거를 합쳐 저장한다. A만 바뀌면 A–B와 A–C를 다시 확인하고 B–C는 그대로 둔다.

**실측 근거.** 격리 PostgreSQL 18에서 온통청년 제목 3,997건과 정부24 10,898건을 비교했다. 출처 간 제목 후보는 완전 일치 806쌍, 0.50 이상 2,332쌍, 0.70 이상 1,032쌍, 0.80 이상 821쌍이었다. 정부24 내부 완전 일치가 8,266쌍이어서 내부 비교에는 추가 근거를 요구한다. 낮은 제목 점수는 정책 ID·링크로 보완한다. PostgreSQL 17의 전체 규칙 검증은 T4-20에서 수행한다. [통합 비교 7~11장](../api-research/mvp4/COMPARISON-RESULT.md#7-제목-정규화-전후-동일-제목-비교)

### 5.2 판정·대표·재검수

- **판정.** 내용 검수와 중복 검수는 별개다. 중복 검수는 사업·대상 지역·자격·모집 연도/회차·신청 범위가 모두 같으면 `SAME`, 독립 모집이면 `DISTINCT`, 모호하면 판단을 제출하지 않고 대기로 둔다. 관리자는 동일 또는 별개만 제출한다. 기존 `DISTINCT`와 `UNLINKED`는 바로 동일로 변경할 수 있다. 같은 그룹의 원본을 분리할 때는 구성원 해제를 사용한다. 중복 판단과 그룹 변경은 사유를 남긴다.
- **승인 제한.** `PENDING`·`REVIEW_REQUIRED` 상태인 쌍은 양쪽의 내용 승인을 막고 미확인 건수에 포함한다. 그룹에 재검수 중인 `SAME` 쌍이 없으면 같은 그룹 내부의 유효한 `UNDECIDED`는 `SAME_GROUP`으로 표시하고 승인 제한과 미확인 건수에서 제외한다. 표시 상태를 계산할 때는 쌍의 원래 판단을 유지한다. 탐지되지 않은 쌍은 만들지 않는다. 내용 거절은 중복 상태와 무관하다.
- **그룹 확정.** 관리자가 쌍을 `SAME`으로 확정하고, 합쳐질 구성원 중 대표 원본 한 건을 고른다. 기존 그룹이 없으면 만들고, 한쪽에 있으면 그 그룹에 추가한다. 편입·병합 전 양쪽 그룹의 전체 구성원과 현재 대표, 합류할 원본을 확인한다. 구성원 원본의 `duplicate_group_id`를 확정 그룹으로 설정한다. 두 그룹을 합칠 때는 선택한 대표가 속한 그룹 ID를 유지하고 나머지 그룹을 종료한다. 같은 그룹 안에서 쌍의 동일 여부만 재확인할 수 있다. 대표는 그룹 행에 한 번 저장하고 다른 그룹 구성원이나 후보 쌍에 복사하지 않는다.
- **최신 판단 우선.** 관계와 그룹의 변경 번호 및 대표 원본 해시 검증을 통과한 동일 확정을 기준으로 한다. 직접 판단한 쌍에는 `CONFIRM_SAME`을 기록한다. 그룹에 편입하거나 두 그룹을 합칠 때, 최종 구성원 사이의 다른 `DISTINCT`·`UNLINKED` 관계만 `SAME`으로 바꾸고 `needs_review=false`로 둔다. 예를 들어 A·B 그룹과 C·D 그룹을 A–C로 합치면 기존 B–D 별개 판단에도 동일 판정을 적용한다. 그룹 밖 관계, 다른 미판정 쌍과 기존 동일 쌍의 자동 재검수 상태는 유지한다.
- **병합 이력.** 기존 관계 행마다 변경 번호를 한 번 올리고, 이전 이력 뒤에 `GROUP_MERGE`를 추가한다. 작업자, 사유, 시각은 직접 판단과 같고, 변경 전후 상태와 근거는 해당 관계의 값을 쓴다. 그룹 이력에도 직접 판단 쌍의 ID와 유지한 그룹 ID를 남긴다. 그룹과 소속, 노출, 관계 및 이력을 같은 트랜잭션에서 확정한다.
- **대표와 목록.** 대표를 지정할 때 관리자가 확인한 버전의 해시를 검사한다. 그 버전이 이미 승인됐으면 즉시 대표만 목록에 노출한다. 승인 전에는 대기 해시를 기록하고 기존 노출을 유지한다. 아직 공개되지 않은 하위 정책은 이 기간에 승인돼도 목록에서 숨긴다. 지정한 버전의 승인과 목록 전환은 같은 트랜잭션에서 확정한다. 이때 대기 해시를 지우고 그룹 버전을 올린다. 지정 버전이 거절되거나 대체되면 기존 노출을 유지하며 관리자가 대표를 다시 지정할 수 있다. 각 정책의 승인본과 상세 UUID는 유지한다.
- **자동 재검수.** 증거 지문은 제목·기관·원문/구조화 자격·연도/회차·신청기간·지원내용·신청/참고 URL·규칙 버전으로 구성한다. 조회수·수집/수정 시각만 바뀌면 유지한다. `SAME` 증거가 바뀌면 그룹을 유지하고 `needs_review`를 켠다. 근거를 잃은 `UNDECIDED`는 비활성으로 둔다. 수집에서 `DISTINCT` 또는 `UNLINKED`에 새 근거가 생겨 후보가 되면 이전 판단은 이력에 남기고 대기로 돌린다. 관리자가 임의로 재검수 상태를 만들 수 없다.
- **그룹 편집.** 관리자 대표 변경은 새 대표를 지정하고 같은 목록 전환 기준을 적용한다. 구성원 연결 해제는 해당 원본의 그룹 ID와 목록 숨김을 해제하고, 그 원본과 남은 구성원 사이의 `SAME` 및 대기 의심 쌍을 사유와 함께 `UNLINKED`로 기록한다. 해제 대상이 대표이고 두 건 이상 남으면 관리자가 새 대표를 고른다. 한 건 이하가 남으면 그룹을 종료하고 남은 원본의 그룹 ID와 목록 숨김도 해제한다. 같은 증거의 해제 쌍은 자동으로 다시 대기에 올리지 않는다.

## 6. 탐색·매칭·공개 UI

### 6.1 검색·필터·정렬

**공개 대상 선정 → 필터 → 자격 판정·점수 → 정렬 → 페이지** 순으로 처리한다. 승인본과 원본의 목록 노출 상태를 함께 조회해 목록에 포함할 정책을 고른다. 대표로 전환한 그룹에서 대표가 필터에 맞지 않아도 하위 정책으로 대체하지 않는다. 상세는 승인 원본을 가져온다.

검색어는 NFKC·소문자 변환 후 유니코드 공백으로 나눈다. 각 토큰이 제목·설명·지원내용·지원대상 중 한 필드 이상에 문자열로 포함돼야 한다. 모든 토큰이 제목에 있으면 제목 일치로 본다. 토큰을 와일드카드·정규식으로 해석하지 않는다. 분야는 배열 포함, 출처·상태는 정확 일치다. 기본 목록은 `CLOSED`를 제외한다.

| 정렬 | 우선 비교 |
| --- | --- |
| `recommended`, 사용자 조건 있음 | 점수 내림차순 → 제목 일치 → `CLOSING_SOON` 우선 |
| `recommended`, 키워드만 있음 | 제목 일치 |
| `newest` | 공통 동점 기준 |
| `deadline` | 신청 가능·마감 임박의 종료일 오름차순 → 접수 예정의 시작일 오름차순 → 상시 → 확인 필요 → 마감 |

동점 기준은 원본 최초 등록일 내림차순(NULL 마지막) → 외부 ID·출처·공개 UUID 오름차순이다. 등록일은 같은 정밀도, ID는 로케일과 무관한 문자열 순서로 비교한다. 명시 정렬을 우선하고, 미지정이면 조건 또는 검색어가 있을 때 `recommended`, 없으면 **`newest`**다. 둘 다 없이 `recommended`를 명시하면 동점 기준만 적용하고 `appliedSort`는 그대로 반환한다.

### 6.2 신청 상태

요청당 한국 날짜(`Asia/Seoul`)를 한 번 계산한다. 온통청년 `0057003` 또는 정부24 전체 원문이 공백 정리 후 `마감/신청마감/접수마감/신청종료/접수종료`면 `CLOSED`가 우선한다. 온통청년 `0057002`와 빈 원문/‘상시’, 정부24 `상시신청`과 빈 원문/같은 문구는 `ALWAYS_OPEN`이다. 상시 유형과 원문이 충돌하거나 `접수기관별상이`면 `UNKNOWN`이다.

기간 원문 전체가 `시작일~종료일`이어야 한다. 온통청년은 `YYYYMMDD`·`YYYY-MM-DD`, 정부24는 `YYYY.MM.DD`·`YYYY-MM-DD`를 허용한다. 양 끝 날짜의 달력 유효성을 확인한다. 정부24 유형은 `기간설정`·`직접입력` 또는 미입력이어야 한다. 유형 미등록·기간 상충·역전·누락·복수 회차·상대 조건은 날짜를 NULL로 두고 `UNKNOWN`이다. 정상 구간은 시작 전 `UPCOMING`, 종료 후 `CLOSED`, 종료일 포함 0~7일 `CLOSING_SOON`, 8일 이상 `OPEN`이다. [PRD 5장](../PRD.md#5-신청-상태) · [정부24 실측 8장](../api-research/mvp4/GOV24-RESULT.md#8-등록수정일신청기간과-변경-감지)

### 6.3 사용자 조건

| 항목 | 온통청년 | 정부24 |
| --- | --- | --- |
| 나이 | 0~120 범위 안의 정수 양끝, 순서 정상. `0~0`은 확인 필요. 공식 ‘제한 없음’ 표기가 구조화·원문과 일치하면 무제한. 0 또는 120 경계에 명확한 근거가 없거나 제한 여부와 상충하면 확인 필요 | `JA0110/JA0111`의 유효 양끝을 저장하되 신뢰 여부를 별도 판단한다. 두 값이 1~119이고 대상·선정의 명시적 단일 연령 범위와 일치할 때만 자동 비교한다. 0·120·200·999·120000, 한쪽 값 누락, 본문과 충돌, 기준일·예외가 있는 경우 확인 필요 |
| 취업·학력 | 기존 공식 값으로 분리한다. 입력 코드 하나라도 허용값에 부합하면 가점. 무제한 코드가 모순 없이 확인되면 0점. 알려진 값만 있고 모두 불일치하면 제외 후보. 혼합된 미확인 값 때문에 불일치가 확정되지 않으면 확인 필요 | `JA0326/JA0327` 및 `JA0317~JA0320`으로 필수 취업 상태·최종학력을 만들지 않는다. 취업·학력 입력 시 확인 필요, 0점 |
| 거주지역 | 공식 현행 지역표에서 동일·부모·자식은 관련. 형제 지역은 관련 판정 및 가점에서 제외한다. 현행 연결을 확인할 수 없는 지역만 있거나 공식 코드와 원문이 상충하면 확인 필요 | 기관 소재지/코드는 자격·지역 관련성에 쓰지 않는다. 전용 지역 자료가 없으므로 입력 시 확인 필요, 0점 |

정부24 연령은 대상·선정 문장의 `만 N세 이상 M세 이하` 또는 `만 N세~M세` 한 구간과 대조한다. 복수 범위·출생연도·기준일·연령 예외나 별도·재량 조건으로 확정할 수 없으면 보류한다. 온통청년도 같은 패턴의 다른 연령, 공식 기준과 다른 원문, 취업·학력 제한 없음 또는 제외 문구와 코드의 상충은 확인 필요다. 추가 자격·참여 제한의 `hasExtraText`는 필드별 앞뒤 공백을 제거한 뒤 빈 값이나 `해당없음`을 제외해 계산한다. 다른 문구가 있으면 기존처럼 불확실한 불일치를 제외하지 않는다. 원문은 보존한다. 소득·가구 등 복합 조건은 상세 원문에서 확인한다.

입력별 판정은 `MATCHED/EXCLUDED/UNKNOWN/UNRESTRICTED`, 미입력은 `NOT_PROVIDED`다. 확실한 나이·취업·학력 불일치가 있으면 제외한다. 지역은 관련성만 본다. 부합 나이·취업·학력 각 1점, 지역 관련 0.5점, 최대 3.5점이다. 미입력·제한 없음·확인 필요는 0점이다. 조건 입력 시 태그 순서는 나이·취업·학력 일치 → `EXTRA_REVIEW` → 항목별 확인 → 지역 관련/확인이다. 항목당 한 번, 확인된 다른 지역은 지역 태그 없음이다. [통합 비교 6장](../api-research/mvp4/COMPARISON-RESULT.md#6-나이지역취업학력소득신청기간의-구조화품질)

### 6.4 화면

`/`는 `/policies`로 이동한다. 카드는 제목·분야·출처·소개(최대 두 줄)·상태·기간·태그를 표시한다. 검색어는 버튼/Enter로 적용한다. 결과 수·상단 페이지 이동·건수 선택을 제공한다. 적용 검색어·조건·필터·정렬·건수는 `sessionStorage`로 복원한다. 직접 고른 정렬은 필터 변경 후에도 유지한다. 적용 검색어·조건·필터·건수·정렬 변경 시 1페이지로 이동하고 최신 검색 응답만 표시한다. 인기순과 조회수는 제거한다.

`/policies/[id]`는 해당 승인본의 내용·대상·자격·기간·기관·절차·서류와 7.1절의 링크를 보여준다. 링크가 없으면 ‘링크 없음’, 목록 전환을 마친 그룹의 하위 정책에는 승인된 대표 이동 링크를 표시한다. 사용자 조건은 상세 URL에 싣지 않는다. 카드·상세·페이지 이동은 키보드와 좁은 화면에서 조작할 수 있어야 한다.

## 7. API와 관리자 UI

### 7.1 공개 API

공통 접두사는 `/api/v1`, 타입과 Zod 검사는 `packages/shared`다. 잘못된 UUID·enum·숫자·미등록 필드는 `400 BAD_REQUEST`다.

| 방식·경로 | 요청 | 성공 응답 |
| --- | --- | --- |
| `POST /policies/search` | `{ keyword?, category?, source?, applicationStatus?, includeClosed?, sort?, conditions?, page?, limit? }` | `200 { items: PolicyCard[], pagination, appliedSort }` |
| `GET /policies/:id` | 공개 UUID | `200 PolicyDetail`, 공개본이 없으면 404 |
| `GET /meta/categories` | 없음 | `200 CategoryCode[]`. 현재 목록에 노출 가능한 승인본에서 사용한 공통 분야 코드, 3.2절의 순서 |
| `GET /meta/sources` | 없음 | `200 {code: PolicySource, label: string}[]`, 온통청년·정부24 순서 |
| `GET /meta/regions` · `GET /meta/eligibility-codes` | 없음 | 기존 현행 지역과 취업·학력 옵션 응답 |

`keyword`는 trim 후 100자 이하(빈 값은 미입력), `category`와 `source`는 코드 하나다. `applicationStatus`·`sort`는 6.2·6.1절을 따른다. `includeClosed` 기본은 false이며 명시 상태가 우선한다. `conditions`는 `{age?: 1..120 정수, regionCode?: 현행 5자리, jobCode?: 공식 코드, schoolCode?: 공식 코드}`다. `page`는 양의 안전한 정수(기본 1), `limit`은 10/20/50(기본 20). `pagination={page,limit,total,totalPages}`에서 빈 결과는 `totalPages=0`, 범위 밖 페이지는 `items=[]`다.

`PolicyCard` 필드는 `id, title, source, categories, category, subcategory, descriptionPreview, benefitPreview, applicationStatus, applicationPeriodText, applicationStartDate, applicationEndDate, score, tags`다. `categories`는 공통 코드 배열, `category/subcategory`는 원분류 또는 NULL이다. 미리보기는 공백 정리 후 최대 200자(없으면 빈 문자열). 기간 원문·날짜는 없으면 NULL, 날짜는 `YYYY-MM-DD`다.

`PolicyDetail`은 카드에 `externalId, description, benefitText, targetText, ageRangeText, jobConditionText, schoolConditionText, regionText, extraQualification, participationRestriction, representativePolicyId, links, sourceDetails`를 추가한다. 상세 점수·태그는 0·빈 배열, 대표 UUID는 목록 전환을 마친 그룹에 다른 공개 대표가 있을 때만 값이 있다. `links[]`는 `{label,url}`이며 라벨은 ‘신청’, ‘참고’, ‘출처’다.

`sourceDetails` 필드는 `purposeText, selectionText, agencyName, agencyType, departmentName, receptionOffice, inquiryText, applicationMethodText, applicationChannelText, requiredDocuments, officerDocuments, identityDocuments, statuteText, ordinanceText, administrativeRuleText, applicantTypes, benefitTypes`다. 정부24는 3장, 온통청년은 승인 원문의 신청방법·서류·기관·심사를 쓴다. 없는 텍스트는 NULL, 배열은 빈 배열이다. 공개 응답에서 원본 JSON·조회수는 제외한다.

### 7.2 관리자 정책 API

관리자 인증·쿠키·오류·호출 제한은 기존 계약을 따른다. 모든 POST는 Origin·JSON을 검사하며 응답은 `no-store`다. query는 단일값, 페이지는 양의 안전한 정수 문자열, 건수는 20/50/100(기본 20)이다. 세 batch POST는 64KiB, 그 외 16KiB다. [MVP2 SPEC 4·7장](../mvp-2/SPEC.md) · [MVP3 SPEC 7장](../mvp-3/SPEC.md#7-api와-공용-타입)

| 방식·경로 | 요청 | 성공 응답 |
| --- | --- | --- |
| `GET /admin/reviews` | 기존 `status, kind, keyword, sourcePolicyId, importance, sort, page, limit`에 `source?, category?, duplicateState?, quality?, duplicateGroupId?` | `200 {items: ReviewListItem[],pagination}`. 목록 요약 확장 |
| `GET /admin/reviews/:id` | 후보 UUID | `200 AdminReviewDetail`. 기존 기준본·변경본·현재 공개·최신 원본과 차이, 경고, 중복 관계 요약, `canApprove`를 추가 |
| `POST /admin/reviews/:id/approve` | `{contentHash,baseContentHash}` | 기존 `200 {id,status,policyId,closedAt}` |
| `POST /admin/reviews/:id/reject` | 기존 두 해시와 `reason` | 기존 200, 내용·공개본 보존 |
| `POST /admin/reviews/batch-approve` | `{items:[{id,contentHash,baseContentHash}]}` 1~100건 | 기존 `200 BatchReviewResponse` |
| `POST /admin/reviews/batch-reject` · `POST /admin/reviews/batch-status` | 기존 `{items,reason}` · `{ids}` 1~100건 | 기존 항목별 결과 또는 현재 상태 |
| `GET /admin/source-policies/missing` | 기존 `page,limit,keyword,minMissingCount`에 `source?` | 기존 `200 {items,pagination}`. 제목·출처·공개/검수 링크, 마지막 관측과 누락 횟수 |
| `GET /admin/duplicate-relations` | `{sourcePolicyId?,source?,state?,page?,limit?}` | `200 {items: DuplicateSummary[],pagination}`. 양쪽 중 하나가 출처·원본 조건에 맞으면 포함 |
| `GET /admin/duplicate-relations/:id` | 관계 UUID | `200 DuplicateDetail` |
| `POST /admin/duplicate-relations/:id/decision` | `{action,revision,reason,representativeSourcePolicyId?,representativeContentHash?,groupRevisions?}`. `action`은 `CONFIRM_SAME` 또는 `MARK_DISTINCT` | `200 DuplicateDetail`. 쌍의 최신 버전·판단 이력·소속 그룹 |
| `GET /admin/duplicate-groups/:id` | 그룹 UUID | `200 DuplicateGroupView` |
| `POST /admin/duplicate-groups/:id/decision` | `{action,revision,reason,sourcePolicyId?,representativeSourcePolicyId?,representativeContentHash?}`. `action`은 `SET_REPRESENTATIVE/REMOVE_MEMBER` | `200 DuplicateGroupView`. 최신 그룹·구성원·이력 |

`ReviewListItem`에 `categories, duplicateSummary:{unresolvedCount,relatedCount}, qualityWarningCount`를 추가한다. 대기는 `duplicateState`(`UNRESOLVED`/`RESOLVED`/`NONE`)와 `quality`(`HAS_WARNING`/`NO_WARNING`)를 받는다. 중복 상태는 미확인 있음 → 해결된 유효 관계만 있음 → 관계 없음 순으로 판정한다. 대기·이력은 출처·공통 분야를 지원한다. 이력에서 중복은 현재 관계, 경고는 후보 스냅샷 기준이다. 신규에 `importance`를 보내면 400이다. 기존 제목 검색과 이력·누락 정렬을 유지한다. 대기는 중요 → 신규 → 일반 → 경미, 같은 등급은 오래된 순이다. 별도로 오래된순·최신순을 제공하며 시각 동률은 ID 오름차순이다. 기본 대기 목록은 필터를 통과한 후보를 그룹별 한 줄로 묶고, 각 그룹에서 정렬상 첫 후보의 위치를 기준으로 페이지를 나눈다. 그룹 행에 `duplicateGroup: {id,representativeTitle,representativeReviewId,pendingCount}`를 제공한다. 대표의 대기 후보가 필터를 통과하지 않으면 `representativeReviewId`는 NULL이다. `pendingCount`는 필터에 일치하는 그룹 내 대기 후보 수다. 대기 목록에서 `duplicateGroupId`를 지정하면 해당 그룹의 후보를 개별 행으로 조회한다.

`AdminReviewDetail`의 `latestSource/currentPublished`에서 조회수를 제거한다. `changedFields[]`는 `{key,beforeExists,afterExists,before,after}`이며 키는 4.1절을 따른다. `qualityWarnings, latestSourceWarnings, duplicateRelations: DuplicateSummary[], canApprove, approvalBlockedReason: 'UNRESOLVED_DUPLICATES'|null`을 추가한다. `canReview`는 최신·유효 후보 여부, `canApprove`는 여기에 5.2절의 중복 승인 제한을 적용한 결과다. 승인 시 재검사한다.

`DuplicateSummary={id,revision,decision,state,left,right,signals,titleSimilarity,updatedAt}`. `left/right={sourcePolicyId,source,externalId,title,policyId,pendingReviewId,groupId}`이며 없는 참조는 NULL이다. `state`는 `PENDING/REVIEW_REQUIRED/CONFIRMED/DISTINCT/UNLINKED/SAME_GROUP/INACTIVE`다. `DuplicateDetail`은 요약에 양쪽 최신 원본·해시, 승인 스냅샷·UUID 또는 NULL, `evidence`·`history`, 각 그룹의 `DuplicateGroupView` 또는 NULL을 추가한다. 비교 쌍에 포함되지 않은 기존 대표는 `groupRepresentatives: {groupId,sourcePolicyId,contentHash,latestRaw,publishedRaw}[]`로 제공한다. `publishedRaw`는 승인 원본이며 승인본이 없으면 NULL이다. 목록은 `PENDING/REVIEW_REQUIRED` 우선, `updatedAt DESC → id ASC`이며 `INACTIVE`는 명시한 경우만 조회한다.

`DuplicateGroupView={id,status,revision,representativeSourcePolicyId,representativePolicyId,pendingRepresentativeContentHash,members,history}`. `members`는 원본 UUID 순으로 `left/right` 요약에 최신 원본의 `contentHash`를 더한다. 대표 승인 대기 중에는 `representativePolicyId`가 NULL이다.

`revision`은 조회한 양의 정수, 사유는 trim 후 1~1,000자다. 그룹 구성을 바꾸는 `CONFIRM_SAME`에는 `representativeSourcePolicyId`와 `groupRevisions`(관련 활성 그룹의 `{id,revision}[]`, 최대 두 건)가 필요하다. 기존 그룹이 없으면 빈 배열이다. `SET_REPRESENTATIVE`에는 지정할 대표 ID, `REMOVE_MEMBER`에는 해제할 원본 ID가 필요하다. 대표를 빼고 두 건 이상 남으면 후임 대표 ID도 함께 받는다. 대표를 지정하는 요청은 화면에서 확인한 최신 원본의 `representativeContentHash`를 함께 보낸다. 필수 필드 누락, 자료형 오류, 지원하지 않는 요청 동작은 400이다. 제거된 `REOPEN`이나 이력 전용 `GROUP_MERGE`도 요청으로 받지 않는다. 버전·대표 해시·그룹 구성 불일치는 409 `DUPLICATE_STALE`, 잘못된 구성원·불가 전이(같은 그룹 내 별개 판정, 비활성 쌍의 직접 판단 등)는 409 `DUPLICATE_CONFLICT`, 없는 관계나 그룹은 404 `DUPLICATE_NOT_FOUND`다. 미확인 중복은 승인 409 `UNRESOLVED_DUPLICATES`, 일괄 항목 `CONFLICT`다. 인증·본문·출처 오류는 실행 전에 처리한다. 전역 잠금 시간 초과는 개별 검수에서 503 `SERVICE_UNAVAILABLE`, 일괄 검수에서는 해당 항목의 `FAILED / SERVICE_UNAVAILABLE`로 반환한다. 미반영 사실을 안내하고 다른 항목의 결과는 유지한다. 응답을 잃어 반영 여부가 불확실하면 MVP3의 상태 재조회 계약을 따른다.

### 7.3 관리자 정책 화면

검수 대기는 출처·분야·중요도·중복·경고·대기 기간을 구분해 표시한다. 확정 그룹은 대표 제목과 대기 건수를 표시하며, 펼치면 그룹의 나머지 후보를 확인·처리할 수 있다. 신규를 고르면 중요도를 전체로 초기화하고 비활성화한다. 제목은 한 줄 말줄임, 상세에는 전체 제목을 표시한다. 모바일은 항목을 세로로 배치한다. 검색어·필터·정렬·건수·페이지는 탭 세션에서 복원하며 조회 기준 변경 시 1페이지로 이동한다.

내용 검수 상세는 기준본·변경본·현재 공개본과 경고 원문을 비교한다. `/admin/duplicates`·`/admin/duplicates/[id]`에서 두 원본의 중복 근거와 현재 그룹을 보여준다. 관리자는 쌍을 비교해 동일 여부와 대표를 결정한다. 기존 그룹에 추가할 때는 확인 화면에서 현재 대표와 합류할 원본을 함께 보여주고, 대상·지역·회차 등 비교 근거를 확인할 수 있게 한다. 예를 들어 A·B 그룹의 대표가 B라면, A–C 상세에서 A·C를 비교하면서 B도 확인할 수 있다. 관리자가 A–C를 동일로 확정하면 C를 그룹에 추가한다. 편입·병합 전 양쪽 그룹의 전체 구성원 요약(정책명, 출처)과 현재 대표, 병합 후 구성원과 선택한 대표를 보여준다. 기존 별개·해제 판단도 동일로 변경됨을 안내한다. 그룹 화면에서는 대표 변경·구성원 해제를 할 수 있다. 지정한 버전이 미승인이면 ‘대표 승인 대기’를 표시하고 기존 공개 노출을 유지한다고 안내한다. 버전 충돌 시 다시 읽는다. 미확인 중복은 사유·이동 링크와 함께 표시하고 승인만 막는다. 개별·일괄 승인 확인창에는 1장의 공개 기준을 안내한다. 관리자는 별도 체크 없이 승인을 확정한다.

현재 페이지에 표시된 후보 중 최대 100건을 메모리로 선택한다. 그룹을 접으면 그 안에서 숨겨진 후보의 선택을 해제한다. 페이지·필터·정렬·건수가 바뀌면 선택을 초기화한다. 확인창은 선택 수, 거절 시 공통 사유와 같은 원문이 다시 후보가 되지 않는다는 안내를 표시한다. 결과에 성공·충돌·실패·확인 필요 건수·사유·후보 링크를 제공한다. 응답 유실 시 `batch-status`로 조회하며 확인 전 자동 재요청하지 않는다. [MVP3 SPEC 8장](../mvp-3/SPEC.md#8-관리자-화면)

### 7.4 수집 API와 화면

| 방식·경로 | 요청 | 성공 응답 |
| --- | --- | --- |
| `POST /admin/ingestion/runs` | `{source?,requestId}`, 웹 UUID | 202 신규 접수, 200 같은 출처·요청의 기존 실행. `{run}` |
| `GET /admin/ingestion/status` | `source?`와 선택 `requestId` | `200 {source,checkedAt,isRunning,activityWarning,currentRun,lastRun,lastSuccessfulRun,requestedRun}` |
| `GET /admin/ingestion/runs` | `source?,page?,limit?` | `200 {items,pagination}`, 접수 최신순 → ID 오름차순 |
| `GET /admin/ingestion/runs/:id` | 실행 UUID | `200 {run}`, 없으면 기존 404 |
| `GET /admin/ingestion/schedules` | 없음 | `200 {items: ScheduleSetting[]}`, 두 출처 |
| `POST /admin/ingestion/schedules/:source` | `{enabled:boolean,hour:0..23 정수,minute:0..59 정수,revision:양의 정수}` | `200 {setting:ScheduleSetting}` |

시작·상태·목록에서 출처 생략은 `youthcenter`다. 실행 중이면 409 `INGESTION_ALREADY_RUNNING`과 `currentRunId` 또는 NULL을 반환한다. `isRunning`은 확인 불가 시 NULL이며 `activityWarning`은 MVP3 코드 또는 NULL이다. `IngestionRunView`는 MVP3 필드를 유지하고 `failures[]`에 정부24 `endpoint`(기능명)를 선택 추가한다. `result`는 `COMMITTED`일 때만 `{counts:{NEW,CHANGED,UNCHANGED,MISSING},reviewCreatedCount,reviewSupersededCount}`다. 집계는 음이 아닌 PostgreSQL 정수, 시각은 ISO 8601 UTC다.

`ScheduleSetting={source,enabled,hour,minute,timeZone,revision,updatedAt,updatedBy,runtimeState}`. `timeZone='Asia/Seoul'`, `runtimeState='REGISTERED'|'DISABLED'|'UNVERIFIED'`. 버전 충돌은 409 `SCHEDULE_STALE`다. DB 반영 후 등록 실패는 200과 저장 설정·`UNVERIFIED`를 반환한다. 복구는 8.3절.

`/admin/ingestion`은 선택 출처의 실행·기록·마지막 정상 시각·예약을 조회한다. 출처와 출처별 요청 ID를 탭 세션에 보존한다. 실행 중인 출처의 버튼만 잠그고 3초마다 조회한다. 통신·인증 불명에는 마지막 확정 상태를 유지하고 `Retry-After`를 따른다. 실행 결과·DB 반영·집계·실패 단계/기능을 구분해 표시한다. 예약은 한국 시간으로 편집하고 저장·등록 상태를 따로 표시한다.

## 8. 실행·예약·장애 복구

### 8.1 공통 실행과 잠금

| 구간 | 처리와 잠금 |
| --- | --- |
| 접수 | 웹·CLI·예약은 같은 서비스를 쓴다. 전용 DB 세션에서 `pg_try_advisory_lock(bigint)`으로 온통청년 `202610180001`, 정부24 `202610180002`를 획득한다. 같은 출처는 추가 접수하지 않는다. 접수 행에 소유 PID·세션 시작 시각을 기록한다. 웹은 출처와 요청 UUID로 중복 검증 후 202. 접수한 실행은 화면 종료와 무관하게 계속 |
| 수집 | 접수한 전용 세션의 잠금을 유지하되 외부 호출 중 저장 트랜잭션은 열지 않는다. 출처 간 호출·검증·해시 계산은 병렬이다. 실행 소유 세션을 잃으면 새 저장을 시작하지 않는다 |
| 저장 | 같은 세션의 `READ COMMITTED` 트랜잭션에서 **행 잠금 전에** `pg_advisory_xact_lock(202610180003)`을 얻는다. 신규·변경·동일을 분류하고 내용 검수 후보를 정한 뒤, 다른 원본과 중복을 대조한다. 상대 출처의 최신 커밋을 포함해 비교하고 원본·누락·후보·중복 쌍·반영 증거를 함께 커밋한다. 원본 갱신에서 관리자 지정 그룹 소속과 목록 숨김 상태를 유지한다 |
| 검수·관계 | 승인·거절·관계 쓰기도 전역 잠금부터 획득한다. 행 잠금 순서는 `source_policies → policy_reviews → policies → policy_duplicate_relations → policy_duplicate_groups`이고 테이블 내에서는 PK 오름차순이다. 수집도 같은 순서를 따른다. 대표 승인으로 목록을 전환할 때는 영향을 받는 구성원 원본도 이 순서에 따라 잠근다. 증거·그룹 버전을 재확인하고 판단·그룹·이력을 함께 확정한다 |
| 종료 | DB 증거를 확인한 뒤 상태와 오류를 기록하고 세션 잠금을 해제한다. 전역 잠금은 트랜잭션 종료 시 자동 반환된다. 세션 잠금 또는 트랜잭션 해제를 증명할 수 없으면 연결을 풀에 돌려주지 않고 폐기한다 |

수집은 `POLICY_IMPORT_BATCH_SIZE`로 묶어도 트랜잭션 하나다. 일괄 검수는 후보별 잠금·트랜잭션을 사용한다. 전역 잠금 대기는 수집 60초, 검수 후보당 5초까지다. 초과 시 수집은 `DATABASE/BUSY`, 검수는 7.2절의 미반영 결과를 반환한다. 롤백이 확인된 `40P01`(교착)·`40001`(직렬화 실패)만 한 번 재시도한다. COMMIT 결과 불명은 8.2절을 따른다.

온통청년 요청·페이지·재시도·추가 0건 처리는 현행 어댑터를 유지한다. `npm run import:policies -- --source gov24` 또는 `--source youthcenter`를 지원한다. 생략은 온통청년, 잘못된 인자는 호출 전 실패다. HTTP 포트 없이 실행하며 종료 코드는 0 성공, 1 실패, 2 같은 출처 실행 중이다. [MVP2 SPEC 5장](../mvp-2/SPEC.md#5-정책-수집-명세)

### 8.2 실행 증거와 장애 복구

실행 상태는 `ACCEPTED → RUNNING → SUCCESS/FAILED`, 중단은 `INTERRUPTED`다. 새 `result`는 7.4절의 공통 집계만 저장한다. DB CHECK는 공통 집계만 있는 형식과 `publicViewUpdatedCount`가 더해진 과거 형식을 허용하며, 각 집계의 정수 범위를 검사한다. `COMMITTED`일 때만 `result/collected_at`이 존재하고, `SUCCESS`는 `COMMITTED`와 빈 실패 목록이 필요하다. API는 공통 집계만 반환한다.

| 사건 | 확인 및 처리 |
| --- | --- |
| 접수 응답 유실 | 같은 출처·`requestId`로 상태 조회. `requestedRun`으로 확인한 실행 ID를 이어서 사용한다. 같은 ID 재접수는 기존 실행만 반환. 새 요청 ID로 자동 반복하지 않는다 |
| 페이지/API/검증 오류 | 그 출처 실행만 실패. 원본·공개·누락·관계 변화 없음. 다른 출처는 독립적으로 계속 실행 |
| 저장 중 장애 | 소유 세션의 트랜잭션을 롤백하고 실행 기록을 정리한다. COMMIT 완료가 불명확하면 별도 연결에서 실행 ID의 같은 트랜잭션 증거로 확인한다 |
| 프로세스 재시작 | 해당 출처 잠금의 세션 PID·시작 시각으로 진행 여부 확인. 외부 CLI가 지닌 잠금은 활성으로 유지. 소유 잠금이 끝났고 확정 증거가 있으면 `COMMITTED`를 보존한다. 성공 종료가 기록되지 않으면 `INTERRUPTED`로 표시한다. 미반영이 증명되면 `NOT_COMMITTED`, 관측 자체가 실패하면 `UNKNOWN`/`STATE_UNVERIFIED`로 남긴다 |
| 종료 정리/로그 장애 | DB 반영이 확정되면 건수와 수집 시각을 유지한다. 연결 정리 실패는 실패 단계로 표시한다. 진단 로그 장애는 저장 결과와 분리하고 DB 실행 요약·표준 출력에서 확인할 수 있게 한다 |
| 마지막 정상 수집 | 해당 출처의 `SUCCESS + COMMITTED` 중 `finished_at DESC → id ASC`로 최신 행. 최근 실행이 오류여도 과거 정상 시각을 보존한다 |

기존 JSONL에 출처·실행 UUID·트리거·단계·정부24 기능/페이지·시도·집계·안전한 실패 코드를 기록한다. 인증키·헤더·원문 예외·사용자 조건은 기록하지 않는다. 조회 실패는 확인 불가로 표시하며 집계를 0으로 대체하지 않는다. 출처별 연결 폐기·잠금 반환·복구 계약은 유지한다. [MVP3 SPEC 6장](../mvp-3/SPEC.md#6-수집-실행과-기록-정리)

### 8.3 예약 설정과 전환

이관은 두 출처에 04:00 비활성 행을 만든다. **기존 예약 중지 후 새 HTTP 시작 전** 실제 배포의 `POLICY_SCHEDULE_ENABLED`를 온통청년 `enabled`로 복사해 확인한다. 이후 예약은 DB를 기준으로 하며 환경변수는 전환에만 쓴다. 정부24는 운영 확인 후 명시적으로 활성화한다.

단일 HTTP 인스턴스의 `SchedulerRegistry`에서 출처별 `policy-daily-import:{source}`를 관리한다. Cron은 `0 {minute} {hour} * * *`, 시간대는 `Asia/Seoul`이다. 시작·저장 후 등록/교체/해제하고, 장애 이후 **30초마다** DB 버전을 대조해 복구한다. 출처별 갱신을 직렬화하며 구버전이 최신 등록을 덮어쓰지 못하게 한다.

접수 트랜잭션에서 설정 행을 잠그고 예약 출처·버전을 다시 검사한다. 구버전·비활성 설정과 같은 출처의 실제 실행이 확인된 회차는 건너뛴다. 잠금만 확인되면 잠시 뒤 같은 회차의 설정·잠금을 한 번 다시 검사해 접수를 시도한다. 이미 확정한 접수는 끝까지 관리한다. 등록 상태가 불명확하면 `UNVERIFIED`를 반환한다. 중단 중 놓친 예약은 자동 실행하지 않는다.

## 9. 검증 시나리오

5.1절의 설계 실측과 별도로, 구현 인수는 실제 진입점과 격리 DB에서 검증한다.

| ID | 검증 영역 | 입력과 통과 조건 |
| --- | --- | --- |
| T4-01 | 전환 전후 무결성 | 운영 규모 MVP3 백업·로그를 PostgreSQL 17 별도 DB에 복원하고 이관한다. 공개 UUID/내용·출처 원본·후보/기준본 해시·상태·누락 횟수·기존 실행 JSON을 전후 읽어 비교한다. 공개/검수 이력의 증가 0, 같은 스냅샷의 온통청년 해시 전건 일치. 대표 미확정 상태에서 공개 집합 동일 |
| T4-02 | 스키마 제약·복원 | 출처·자료형/범위·쌍의 자기 참조/역순/중복, 존재하지 않는 그룹·다른 그룹 소속 대표의 외래 키 위반을 거부한다. 후보·그룹 소속·예약·신규 실행까지 백업에서 복원해 동등성·시퀀스·인덱스를 확인하고 승인·수집을 재개한다 |
| T4-03 | 정부24 전수 성공 | 세 보관 데이터셋 재생과 별도 허용된 실API 실행으로 ID·각 집계·호출량을 대조한다. 저장 샘플의 조인 원본 3개와 최신 해시·공개 격리를 DB·API에서 읽는다. 1,000건 검증과 세 첫 페이지의 재조회 증거 |
| T4-04 | 수집 차단 | 총계 변경, 초과 페이지 데이터, 중복 ID·부분 집합·누락 제목·비정상 0건, 첫 페이지 교체, 200 오류·HTTP 429·타임아웃. 실패 사유에 따라 허용된 재시도 이후 호출을 중단하며 기존 데이터와 누락 횟수 동일 |
| T4-05 | 필드 정규화 | 실측 93개 키 매핑 전부, 정수/문자열/NULL·부재·빈 값·잘못된 링크·취업/학력 플래그를 확인. 실제 기간 유형 4종과 정확한 단일 구간 329건을 재검산 |
| T4-06 | 변경·재수집·누락 | 기능별 한 필드만 변경, 조회수만 변경, 변경본 전환·거절 반복·공개본 복귀, 타 출처 수집과 두 연속 누락 및 복귀. 원본 해시와 집계·후보 상태·공개 UUID 일치 |
| T4-07 | 중요도·품질 | 3장의 등급, 추가/삭제/NULL, 미분류 중요, 날짜·나이·링크 경고가 상세/목록 동일. 경고 포함 승인과 필수 무결성 오류 차단 확인. 별도 확인값 없이 개별·일괄 승인하고 계약에 없는 추가 필드는 400으로 거부 |
| T4-08 | 중복 검출 | 같은 원본의 미변경 재수집으로 후보가 생기지 않고, 미변경 원본은 다른 신규 원본의 비교 대상이 된다. 미공개 대기 원본이 누락된 뒤 다른 출처에서 동일 정책을 수집해도 후보를 찾는다. 같은 상세 URL을 공유한 두 원본은 정부24 수집 전에도 후보가 되며, 세 번째 원본이 바뀌어도 기존 두 원본의 관계가 유지된다. 세 쌍이 탐지되면 각각 근거를 저장한다. 국민취업지원제도 구형 ID 포착, 고용24/경기민원24 홈 단독 제외, ‘출산장려금 지원’ 지역별 별개, 문화예술패스 중앙/충북 회차 보류. 사유·출처별 쌍 규모 집계 |
| T4-09 | 결정·노출·해제 | 탐지만으로 목록 유지. 공개된 B·C는 지정한 A 버전이 승인될 때까지 목록과 상세에 남는다. A의 예전 승인본이 있어도 새 버전 승인과 함께 A만 목록에 노출되고 B·C 상세 UUID는 유지된다. 지정 버전이 이미 승인돼 있으면 즉시 전환한다. A·B 그룹에 C를 추가할 때 A–C 상세에 기존 대표 B와 합류 대상 C가 보이고, 확정 전까지 C의 소속을 유지한다. 대표 변경·구성원 해제·그룹 종료와 오래된 버전 거부를 확인한다. 별개·해제를 직접 동일로 바꾸거나 편입·병합으로 변경할 때 이전 이력과 원인 관계 ID를 확인한다. 그룹 밖 관계와 미판정 쌍은 유지하고 저장 실패 시 함께 롤백한다 |
| T4-10 | 재검수와 승인 | 수집 근거 변경으로 자동 재검수할 때 기존 확정 그룹을 유지한다. 수동 재검수 요청은 400으로 거부한다. 미확인 관계는 내용 승인만 제한한다. 해결된 그룹 내부 쌍(`SAME_GROUP`)은 미확인 건수와 승인 제한에서 제외한다. 대표 대기 버전을 거절하거나 대체하면 기존 노출을 유지하며, 대표 변경·연결 해제로 노출을 다시 판정한다. 부분 성공과 응답 유실 후 재조회 확인 |
| T4-11 | 공개 결과 계약 | 4필드 검색, 여러 검색어가 필드에 나뉜 경우, 복수 분야, 출처와 상태 조합, no result/초과 페이지, 원본·검수 형식 누출 방지. 기존 UUID로 들어가서 링크·대상·기간 확인 |
| T4-12 | 날짜·조건·정렬 | 한국 자정과 마감 포함 7/8일, 기간 유형·역전·복수·마감 우선, 나이 0~0·정부24 15~70과 본문 15~69 상충·Y/null, 온통청년 OR·`해당없음`과 실제 예외, 형제 지역 0점·폐지 코드 확인, 확실한 불일치만 제외. 정렬과 페이지 경계 동률을 서버나 DB 세션 시간대에 의존하지 않고 동일 결과로 확인 |
| T4-13 | 공개/관리자 웹 | 실제 Next.js 프록시에서 모바일·데스크톱·키보드 검증, 로그인·검색/필터/페이지, 상태 복원, 상세 복귀, 일괄 선택 초기화, 그룹 대기 후보 펼치기와 검수 상태 유지, 경고와 관계 사유·대표 표시, 기존 인기순/조회수 제거 |
| T4-14 | 출처별 경쟁 | 같은 출처 웹·CLI·예약 경쟁에서 접수 1회. 서로 다른 출처의 HTTP 호출 중첩, 최종 저장/중복 탐지 직렬화, 먼저 저장한 출처의 신규와 두 번째 출처가 미확인 중복 후보 쌍 1건을 저장 |
| T4-15 | 검수·수집 경합 | 승인(개별/일괄)·중복 판정·그룹 변경·수집을 동시에 실행해 응답 유실과 버전 충돌을 재현한다. 구버전 승인·이중 소속 없이 원본·후보·공개·그룹이 일치한다. 전역 잠금 대기를 초과한 개별 요청은 503, 일괄은 해당 후보만 미반영으로 기록한다 |
| T4-16 | 복구 | 접수/COMMIT 응답 유실, 소유 연결 단절, 외부 CLI 동작 중 웹 재시작, 런타임 중지·로그/정리 실패. 실제 잠금·실행 증거 대조, 집계를 0으로 오인하지 않음, 해당 실행의 누락 재합산 0 |
| T4-17 | 운영 UI·예약 | 한국 시간 등록·변경·비활성·재시작·접수와 동시 변경, 기존 04:00 이관, 두 출처 설정과 상태 복원. 구버전 작업은 실행되지 않고 접수된 작업은 종료한다. 상태 조회와 예약 접수가 겹치면 잠금만 잡힌 경우 한 번 재확인하고 실제 수집이 시작됐으면 건너뛴다. DB 저장 후 등록 실패를 주입해 재동기화를 확인한다 |
| T4-18 | 보호·호환 | 인증 없는 관리자 요청, Origin/JSON·잘못된 enum/ID·큰 본문·호출 제한. SQL·키·사용자 조건 노출 없음. 과거·신규 실행의 두 JSON 형식을 보존하고 관리 API가 공통 집계를 반환하는지 확인 |
| T4-19 | 관리자 처리 성능 | 관리자 5,000 대기 후보, 관계·품질이 포함된 출처/분야 필터 및 상태 조회. 기본·복합 쿼리 20회 워밍업 후 30회 각각의 HTTP p95 ≤2초, N+1 조회 없음. 100건 일괄 성공/부분 성공과 프록시 30초 대기/재확인 계약 |
| T4-20 | 실제 규모·PostgreSQL 17 | 온통청년 약 4천·정부24 약 1.1만으로 PostgreSQL 17에서 제목/링크 점수·후보 수를 재측정. 첫 수집의 DB 저장·전역 잠금 보유 ≤60초, 반복 동일 ≤15초, 공개 복합 검색 30회의 HTTP p95 ≤1초를 목표로 검수한다. HTTP·네트워크, 검증, 전역 잠금 대기·보유, 중복 질의, 원본 메모리와 쿼리 수를 따로 기록한다. 초과 시 실행 계획을 대조하고 검색·탐지 의미를 유지해 개선한다 |

1. 단위 테스트는 날짜·매핑·해시·조건·대표/정렬의 경계를 검사한다. 통합 테스트는 실제 PostgreSQL·TypeORM·NestJS API·CLI·예약에서, E2E는 수집 → 검수·중복 판단 → 공개 → 해제에서 확인한다.
2. 정부24 원본은 `docs/api-research/mvp4/gov24/raw/`, 집계는 `docs/api-research/mvp4/gov24/local/`다. 보관본 재생·실제 계정 호출·운영 전환은 각각 기록한다. [온통청년 비교 입력](../api-research/mvp4/COMPARISON-RESULT.md#1-자료-전체-정책-수와-조사-범위)
3. 계정별 호출 한도·리셋, JA 플래그 의미, 상세·조건 변경의 수정일 반영 여부는 미확인이다. 운영 활성화 요건은 3.1절을 따른다.
