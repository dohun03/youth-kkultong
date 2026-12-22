# MVP3 실행 기록 백업·복원과 버전 전환 지침

기준: [SPEC 5.3절·9장](SPEC.md), [PLAN Step 34~35](PLAN.md). API(서버 요청 인터페이스), CLI(명령줄 실행), Migration(스키마 변경 기록)은 같은 검증 이미지로 전환한다. 기존 검수 데이터의 기본 보존 정책은 [MVP2 운영 지침](../mvp-2/OPERATIONS.md)을 이어받는다.

이 문서는 Step 34의 별도 환경 재현과 Step 35의 실제 대상 환경 절차를 구분한다. 대상 적용은 [Step 35 리포트](reports/step-35.md)에 완료 근거를 기록했다. Step 34에서는 기존 서비스의 API·CLI·Cron(예약 실행), DB 접속 대상과 영구 볼륨을 변경하지 않는다. 대상 환경 중지·전환은 Step 35 요청을 받은 뒤 수행한다.

## 1. 보존 대상과 백업 완료 기준

| 대상 | 보존 내용 |
|---|---|
| `policies` | 공개 UUID, 본문·원문·해시, 조회수와 시각 |
| `source_policies` | 원본 UUID, 최신 원문·해시, 수집 시각과 누락 정보 |
| `policy_reviews` | 후보·이력 UUID, 두 스냅샷·해시, 상태·처리자·시각·사유 |
| `ingestion_runs` | 실행·요청 ID, 실행 방식·소유 세션, 단계·종료·반영 상태, 집계·안전한 실패 정보 |
| `regions`, `migrations` | 지역, 적용 Migration과 시퀀스 |
| `/app/logs` | 기존 JSONL 전체와 MVP3 실행의 같은 runId 로그 |

MVP3 백업은 위 6개 테이블과 모든 제약·인덱스 및 로그를 포함한다. 과거 로그를 `ingestion_runs`로 변환하지 않는다. 실행 기록이 0건인 초기 환경도 0건과 테이블 존재를 기록한다. DB와 로그 백업은 같은 쓰기 중단 구간에서 만든다.

관리자 자격과 서명 키, 온통청년 키는 `.env` 또는 비밀 저장소에서 별도 보관하고 보고서·명령 인자·Git에 넣지 않는다. 백업 폴더는 `700`, 파일은 `600`, `backups/`의 Git·Docker 제외를 유지한다. 호스트 장애에 대비한 별도 저장소 보관도 필요하다. 이 Step에서 자동 백업이나 보관 기한 삭제 작업을 등록하지 않는다.

완료 판정은 다음을 모두 만족해야 한다.

- `pg_dump -Fc --no-owner --no-acl`와 전체 로그 보관 성공, `SHA256SUMS` 검증 성공.
- 새 빈 DB에 `pg_restore --exit-on-error --single-transaction --no-owner --no-acl` 실제 복원.
- 6개 테이블의 모든 행 해시·건수, 검수 상태, 실행 상태·반영 상태, 제약·인덱스·Migration 시퀀스 일치.
- 원본·복원본의 공개·검수·수집 기록 API 결과 일치. 복원 API의 실제 수집 상태 조회가 정상 동작.
- 파일별 로그 해시와 기존 데이터 보존 일치, 검증 정리 성공.

건수만 같거나 dump 파일이 생성된 것만으로 복원 완료를 판정하지 않는다. `.partial`, 실패 로그만 있거나 `verification.json`이 없는 묶음은 완료가 아니다.

PostgreSQL이 복원 중 부분 인덱스의 배열 형변환 표기를 바꾸는 경우, 인덱스 본체와 SPEC의 전체 상태별 포함 여부를 비교한다. `ACCEPTED/RUNNING`의 4가지 중복 조합도 실제 INSERT(행 추가)에서 거부되는지 확인하고 롤백한다. ORM이 JSON 기본값의 형변환 표기만 다르게 읽는 경우에는 실제 DB SQL 정의와 빈 배열 값을 먼저 대조한 뒤 검증 인스턴스의 비교 표현만 맞춘다. 검증 결과의 `constraintChecks`, `schemaDefaultEvidence`에 해당 근거를 남긴다.

## 2. Step 34의 분리된 전환·복원 재현

실행 위치는 저장소 루트다. Docker 접근, PostgreSQL 17.11 로컬 이미지, 기존 API 컨테이너의 실제 온통청년 키 및 MVP3 전환 전 백업이 필요하다. 새 이미지 태그를 사용해 기존 서비스 이미지를 덮어쓰지 않는다.

```bash
npm run build --workspace apps/api
docker build --target api -t youth-kkultong-mvp3-step34:8ba5d9c .
STEP34_IMAGE=youth-kkultong-mvp3-step34:8ba5d9c \
  node --test --test-reporter=spec apps/api/test/live/mvp3-transition.live.cjs
```

`STEP34_IMAGE`는 현재 소스로 빌드한 검증용 태그다. 기본 이전 백업은 `backups/mvp3-step18-20261119-121231/`이며 `database.dump`, `database.sha256`, `logs/policies-import.jsonl`이 필요하다. `STEP34_BASELINE`, `STEP34_SOURCE_DB`, `STEP34_SOURCE_API`로 대상 이름을 지정할 수 있다. 기존 백업을 덮어쓰지 않는다.

검증기는 다음 순서로 실제 수행한다.

1. 원래 DB 6개 테이블과 로그의 읽기 전용 해시 및 기존 예약 설정을 기록한다. 기존 서비스는 중지하지 않는다.
2. 별도 네트워크·임시 PostgreSQL·로그 볼륨을 만들고 **테이블 0개인 빈 DB**에 이관 전 백업을 복원한다. 기존 DB·로그 볼륨은 연결하지 않는다.
3. 구버전 API·CLI를 기동하지 않은 복원 환경에서 다른 DB 연결 0개와 공통 Advisory Lock(수집 세션 잠금)을 확인한다. 전환 직전 DB와 로그를 새로 백업한다.
4. 새 이미지의 실제 Migration CLI로 3개 → 4개 Migration을 적용한다. 기존 정책·원본·검수·지역의 전체 행과 UUID·검수 이력이 동일하고 Migration이 4개, 실행 테이블이 0건인지 확인한다.
5. 같은 이미지의 새 API를 시작해 실제 건강 상태·관리자 인증·중요도 목록·빈 수집 상태를 확인한다. 원래 예약 설정은 유지하고 분리 환경의 예약만 끈다.
6. **같은 이미지의 실제 CLI**로 온통청년 전체 페이지를 50건씩, 요청 간 3초로 수집한다. API에서 진행·종료·마지막 정상 시각을 조회하고 실제 DB 및 같은 runId의 종료 로그·집계를 대조한다. 미승인 공개 UUID·본문, 기존 처리 이력과 기존 로그 접두부 보존을 확인한다.
7. 키를 비운 별도 CLI에서 실제 실패·미반영·NULL 집계 기록도 만든다. 정책·검수 데이터가 이 실패로 변경되지 않고 마지막 정상 실행이 유지되는지 확인한다. 이 실패 검증을 정상 첫 수집의 대체로 사용하지 않는다.
8. 실제 기동했던 검증 API를 중지하고 활성 실행이 0건인지 확인한 뒤 기존 백업 검증기를 실행한다. DB와 로그를 백업하고, 다시 새 임시 PostgreSQL의 빈 DB에 복원해 실행 기록을 포함한 6개 테이블·API·로그를 대조한다.
9. 전환 직전 백업도 또 다른 빈 DB에 복원해 기존 5개 테이블 전체 행·3개 Migration 및 실행 테이블 부재가 일치하는지 확인한다.
10. 원래 DB·로그·예약 설정이 전후 동일한지 확인하고 **이번에 생성한** 컨테이너·네트워크·로그 볼륨만 정리한다. 백업과 검증 이미지는 남긴다.

새 `backups/mvp3-step34-<임의값>-<시각>/`에 다음을 보관한다.

| 파일 | 근거 |
|---|---|
| `before-migration.dump`, `before-migration-logs.tar` | 실제 전환 직전 복구 지점 |
| `migration.log` | 동일 이미지 Migration의 실제 출력 |
| `first-collection.log`, `missing-key-collection.log` | 정상 첫 수집과 의도한 실패의 종료 결과 |
| `original-before.json`, `original-after.json` | 기존 데이터·로그·예약 보존 |
| `verification.json`, `SHA256SUMS` | 단계별 결과, 이미지 ID, 실제 실행 증거·정리·무결성 |
| `current-state/production.dump`, `ingestion-logs.tar` | 실행 기록을 포함한 새 버전 백업 |
| `current-state/source.json`, `verification.json`, `SHA256SUMS` | 빈 DB 복원의 전체 행·API·로그 대조 |

종료 코드 0, 상위와 `current-state/` 각각 `verification.json`의 `status=PASS`, 상위 `originalUnchanged=true`, `cleanupSucceeded=true` 및 두 SHA-256 목록을 확인한다. 실패한 실행은 실패 상태를 유지하고 새로운 폴더에서 재실행한다. 기존 백업이나 개발 DB를 초기화해 통과시키지 않는다.

## 3. 이미 MVP3인 환경의 백업·복원 검증

기존 검증기 `apps/api/test/live/backup-restore.live.cjs`는 현재 코드의 `ingestion_runs`를 포함한 6개 테이블을 필수로 검사한다. MVP3 이전 DB에는 아래 검증기를 적용하기 전에 같은 버전의 이전 복원 도구를 사용하거나 2절의 분리 전환 재현을 수행한다.

실행 전 API와 같은 DB를 쓰는 CLI·관리자 처리를 종료한다. 활성 실행은 종료 결과를 확인하고, 중단된 실행이면 원래 API의 정상 재기동·상태 재조회로 정리한 뒤 다시 API를 중지한다. 실행 행을 수동으로 고치거나 삭제하지 않는다.

```bash
# 지정 컨테이너는 쓰기가 끝나 실제로 중지돼 있어야 한다.
BACKUP_SOURCE_DB='<백업 원본 DB 컨테이너>' \
BACKUP_SOURCE_API='<중지한 API 컨테이너>' \
BACKUP_DIRECTORY='backups/<새 폴더>' \
  node --test apps/api/test/live/backup-restore.live.cjs
```

검증기는 원본 API 중지·다른 활성 쿼리 없음·활성 실행 없음과 수집 잠금을 확인한다. 원본 API 조회는 읽기 전용 연결을 사용한다. 복원 API는 일반 연결로 실제 부팅·수집 상태 정리 절차를 거치고 조회 전후 전체 행 불변을 확인한다. 백업 원본의 검증기 자체 잠금 때문에 실시간 잠금 표시는 비교 대상에서 제외하고, 보존 대상인 마지막 실행·마지막 정상 실행과 기록 목록·대표 상세를 비교한다. 복원 API의 `isRunning=false`, `activityWarning=NULL`도 확인한다.

확정 집계·실패·NULL과 각 실행의 실제 소유 PID·세션 시작 시각은 전체 행 해시에 포함된다. 복원 후 옛 PID를 활성 실행의 근거로 간주하지 않는다. 정상·실패로 끝난 실행은 그대로 보존하고, 활성·UNKNOWN인 실행은 실제 잠금과 확정 증거로 원래 정리 규칙을 따른다.

## 4. 대상 환경 전환 순서와 Step 35 적용 기록

아래는 Step 35에서 검증해 이후 전환에도 사용하는 실행 절차다. Step 34는 이 절차를 분리 환경에서 재현하고 원래 서비스를 유지한다. 현재 대상 DB에는 이미 Step 18의 실행 테이블이 적용돼 있으므로, 실행 기록이 아직 없다는 이유로 초기화하거나 다시 생성하지 않는다.

1. 실제 DB·로그 볼륨·이미지 ID와 `POLICY_SCHEDULE_ENABLED`의 현재 값을 기록한다. 로그인한 수집 화면에서 진행 중인 수집과 미확정 검수 요청을 마치고, 별도 CLI·수동 Migration·시드 실행도 중지한다. 시작 시각을 정해 새 쓰기를 받지 않는다.
2. API가 실행 중일 때 대상 DB의 사용자·이름과 원래 이미지·로그 볼륨을 읽는다. 설정 전체나 비밀번호를 출력하지 않는다.

```bash
umask 077
dc=(docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml)
mapfile -t transition_target < <("${dc[@]}" exec -T api node -e \
  'const u=new URL(process.env.DATABASE_URL); console.log(decodeURIComponent(u.username)); console.log(decodeURIComponent(u.pathname.slice(1)));')
test "${#transition_target[@]}" -eq 2
transition_backup="backups/mvp3-transition-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 "$transition_backup"
docker inspect --format '{{.Image}}' youth-kkultong-api-1 > "$transition_backup/original-api-image.txt"
"${dc[@]}" exec -T api node -e 'console.log(process.env.POLICY_SCHEDULE_ENABLED)' \
  > "$transition_backup/original-schedule.txt"
```

3. 기존 API를 중지한다. 같은 DB를 쓰는 모든 CLI가 종료됐는지 확인한다. 아래 두 SELECT(조회)는 모두 `0`이어야 한다. 활성 실행이 있거나 연결이 남으면 원인을 확인하고 진행하지 않는다.

```bash
"${dc[@]}" stop -t 120 api
"${dc[@]}" exec -T db psql -X -v ON_ERROR_STOP=1 \
  -U "${transition_target[0]}" -d "${transition_target[1]}" -Atc \
  "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid();
   SELECT count(*) FROM ingestion_runs WHERE status IN ('ACCEPTED','RUNNING');"
```

4. 쓰기가 중지된 상태에서 최신 DB·로그 백업 및 별도 빈 DB 복원을 완료한다. `BACKUP_DIRECTORY`는 아직 없는 하위 폴더로 지정한다.

```bash
BACKUP_SOURCE_DB=youth-kkultong-db-1 \
BACKUP_SOURCE_API=youth-kkultong-api-1 \
BACKUP_DIRECTORY="$transition_backup/current-state" \
  node --test apps/api/test/live/backup-restore.live.cjs
(cd "$transition_backup/current-state" && sha256sum -c SHA256SUMS)
```

아직 MVP3 테이블이 없는 별도 환경이라면 이 명령을 먼저 실행하지 않는다. DB 버전에 맞는 이전 백업·복원 도구 또는 2절의 이관 전 복원 재현으로 복구 가능성을 확인한다. 필수 실행 테이블 검사를 생략해 통과시키지 않는다.

5. 원래 이미지 ID를 재사용할 수 있게 보관하고 검증할 새 API 이미지를 빌드한다. 같은 이미지의 일회성 Migration CLI를 실행한다. 명시적으로 적용되지 않은 Migration만 실행하며, 현재 환경에 이미 적용돼 있으면 그 상태를 유지한다.

```bash
"${dc[@]}" build api web
"${dc[@]}" run --rm --no-deps api npm run migration:show --workspace apps/api
"${dc[@]}" run --rm --no-deps api npm run migration:run --workspace apps/api
"${dc[@]}" run --rm --no-deps api npm run migration:show --workspace apps/api
"${dc[@]}" up -d --no-deps --no-build --force-recreate --wait --wait-timeout 90 api web
test "$(docker inspect --format '{{.Image}}' youth-kkultong-api-1)" = \
  "$(docker image inspect --format '{{.Id}}' youth-kkultong-api)"
curl --fail --silent http://localhost:4000/api/v1/health
```

이미지 빌드 성공이나 컨테이너 시작만으로 전환을 판정하지 않는다. Step 35에서 일반 `up`이 기존 API 컨테이너를 다시 사용한 사례가 있어 명시적으로 재생성하고, 실행 중 API의 이미지 ID를 CLI가 사용할 Compose 이미지 ID와 대조한다. 다르면 수집을 시작하기 전에 재생성과 대조를 마친다.

6. 새 API의 이미지 ID와 첫 수집 CLI의 이미지가 동일한지 확인한다. 별도 구버전 코드나 호스트의 오래된 빌드로 수집하지 않는다. 원래 `POLICY_SCHEDULE_ENABLED`와 한국 시간 04:00 예약을 유지하고 API 인스턴스가 하나인지 확인한다. 검증 환경에서 썼던 예약 비활성 설정을 대상 `.env`에 복사하지 않는다.
7. 같은 Compose 이미지의 실제 CLI로 첫 수집을 수행한다. 실행 기록이 남는 새 버전만 사용한다.

```bash
"${dc[@]}" run --rm --no-deps api node apps/api/dist/cli/import-policies.js
```

종료 코드 `0`과 같은 runId의 `SUCCESS/COMMITTED`, 확정 집계, 마지막 정상 수집 시각을 관리자 수집 화면·실제 DB·파일 로그에서 대조한다. 코드 `2`는 다른 수집이 실행 중이라는 뜻이므로 중복을 제거해 강행하지 않고 현재 실행을 확인한다. 실패·UNKNOWN은 아래 5절에 따라 반영 상태를 먼저 확인한다.

8. 기존 공개 UUID·본문과 검수 이력을 백업 기준과 대조한다. 수집에 따른 공개 조회수 갱신과 대기 후보의 정당한 대체는 기존 본문 공개와 구분한다. 목록 중요도·일괄 검수·상태 재확인·기록 선택과 공개 탐색을 실제 웹에서 확인한다.
9. 전환 후 실행 증거가 포함된 새 백업을 만들고 복원 검증한다. 이 백업 구간에도 쓰기 종료·API 중지·검증 후 원래 API 재시작 순서를 지킨다. 현재 단계의 실패나 필수 미실행이 없을 때만 Step 35와 전체 검증 대응표를 완료 처리한다.

전환 중 실패하면 새 쓰기를 멈추고 실제 반영 상태와 로그를 보존한다. 마지막으로 검증한 백업과 코드·이미지 쌍을 선택한다. 기존 DB에 `--clean`, `migration:revert`, 실행 테이블 삭제를 적용하지 않는다. 전환 직전 백업을 **별도 빈 DB와 빈 로그 볼륨**에 복원하고 전체 행·UUID·이력·로그를 대조한 뒤 접속 대상을 바꾼다. 구버전 코드는 새 쓰기가 들어간 MVP3 DB에 바로 연결하지 않는다. 기존 DB와 볼륨은 계속 보존한다.

빈 DB·별도 로그 볼륨을 사용하는 구체적인 복원 명령은 [MVP2 운영 지침 3절](../mvp-2/OPERATIONS.md#3-보관한-백업을-새-복원-환경에서-사용)을 따르되 백업 버전에 맞는 이미지와 DB 이름을 사용한다. 복원 전에 Migration·시드를 실행하지 않고, 이미 데이터가 있으면 다른 빈 환경을 선택한다.

## 5. 실패·중단·반영 불명 확인

웹은 `/admin/ingestion`, 파일은 기존 `/app/logs/policies-import.jsonl`이다. 실행 ID로 같은 기록을 찾고 실행 결과와 DB 반영 여부를 각각 확인한다.

| 실제 상태 | 확인과 조치 |
|---|---|
| `SUCCESS/COMMITTED` | 확정 집계·collectedAt·같은 runId 종료 로그 대조 |
| `FAILED/NOT_COMMITTED` | 저장 전 실패. 안전한 원인을 해결하고 수동 재시도 판단 |
| `FAILED/COMMITTED` | 저장은 확정됐고 후속 정리가 실패. 확정 결과를 먼저 보존 |
| `INTERRUPTED/COMMITTED` | 실행 종료는 확인 불가지만 저장 증거·집계는 확정. 실제 종료 시각을 지어내지 않음 |
| 종료 상태의 `UNKNOWN` | DB 증거와 실제 잠금에 따른 재확인. 미반영으로 단정하거나 행 수동 수정·자동 POST 반복 금지 |
| `ACCEPTED/RUNNING` | 실제 소유 세션과 잠금 확인. 원래 API의 부팅·상태 조회로 정리하며 기록 삭제 금지 |
| 파일 로그 오류 | DB 실행 기록과 진단 로그를 먼저 확인. 파일 로그 실패를 DB 저장 실패로 바꾸지 않음 |
| 조회 503·확인 불가 | 수집 유휴로 표시하거나 새 수집을 강행하지 않고 연결·잠금 조회를 복구 |

DB 조회 예시의 영문 필드는 각각 실행 ID, 실행 방식, 실행 결과, 반영 상태, 확정 집계, 실패 정보다.

```sql
SELECT id, trigger, status, commit_outcome, result, failures
  FROM ingestion_runs ORDER BY accepted_at DESC, id ASC LIMIT 5;
SELECT id, collected_at
  FROM ingestion_runs WHERE status='SUCCESS' AND commit_outcome='COMMITTED'
 ORDER BY finished_at DESC, id ASC LIMIT 1;
```

원본 SQL·접속 문자열·키·쿠키가 담긴 예외 원문을 사용자 화면이나 보고서에 붙이지 않는다. 분리 전환·복원 근거는 [Step 34 리포트](reports/step-34.md), 실제 대상의 최종 백업 위치·정상 수집 시각·이미지와 전체 인수 결과는 [Step 35 리포트](reports/step-35.md)에 기록한다.
