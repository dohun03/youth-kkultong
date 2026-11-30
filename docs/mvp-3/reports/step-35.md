# MVP 3 Step 35 검증 리포트

- 작성 시각: 2026-11-30 22:45 KST(한국 표준시)
- Step 목표: 실제 대상 환경 적용, 첫 수집과 화면 확인 및 T3-01~51 최종 인수
- 선행 상태: Step 34 커밋 `835c00d`, 시작 시 작업 트리 변경 없음
- 실행 환경: 기존 `youth-kkultong` Docker Compose, PostgreSQL 17.11, Node.js 24.18.0, 실제 Next.js 웹·NestJS API(서버 요청 인터페이스)·Chromium
- 상태: Step 35 및 MVP3 전체 인수 완료
- 후속 확인(2026-12-01): 작업 재개 후 `docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml ps`에서 웹·API·DB 모두 정상 상태를 확인했다. `git diff --check`도 통과했다. 아래 수집·복원 수치는 2026-11-30의 실제 실행 결과다.

## 0. 한눈에 보기

| 항목 | 결과 |
|---|---|
| PLAN / SPEC | Step 35의 3개 항목, 전체 완료 기준 8개, T3-01~51 모두 충족 |
| 실제 대상 전환 | 최신 API·CLI(명령줄 실행) 동일 이미지, 웹 새 빌드, 단일 API |
| Migration(스키마 변경 기록) | 기존 4개 적용 유지, 추가 적용 0개, 전환 직후 전체 행 보존 |
| 이번 검증 | 전환 전·후 실제 백업 복원 각각 1건 통과, 실제 수집 2회 성공, 최종 브라우저 2개 흐름 통과 |
| 기존 근거 | Step 32 API 2,986건·웹 332건, Step 33 웹 인수 265건, Step 34 검증 52건. 이번 재실행 건수에 합산하지 않음 |
| 공개 보존 | 공개 3,391건 UUID·본문·원문·해시 유지, 기존 완료·대체 검수 이력과 로그 보존 |
| 마지막 정상 수집 | `39b4ca44-264e-4510-a633-3728eff2ee84`, `2026-11-30T22:42:56.311000+09:00` |
| 예약 | 기존 활성화 `true`, `0 0 4 * * *`, `Asia/Seoul`, 등록 작업 1개 |
| 미해결 실패 / 필수 미실행 | 없음. 초기 운영 검증 실패와 수정 경위는 3절에 별도 보존 |

진입점: http://localhost:3000/admin/ingestion 및 http://localhost:3000/policies . 제품 소스·API 계약·DB 스키마·환경 파일·패키지 변경 없음. Step 32 이후 제품 소스 차이가 없음을 확인하고 기존 회귀 근거를 연결했다.

## 1. 동작 흐름

```mermaid
flowchart TD
  A[대상 DB·로그·이미지·예약 기준 수집] --> B[수집·검수 종료 확인과 API 쓰기 중단]
  B --> C[최신 DB·로그 백업과 별도 빈 DB 복원]
  C --> D[새 이미지 빌드와 Migration 상태 확인]
  D --> E[API·웹 재생성과 이미지 ID 대조]
  E --> F[같은 이미지 CLI의 실제 전체 수집]
  F --> G[브라우저·DB·종료 로그·정상 시각 대조]
  G --> H[공개·이력·기존 로그 보존 확인]
  H --> I[쓰기 중단 후 실행 기록 포함 재백업·빈 DB 복원]
  I --> J[API 재시작·최종 웹 인수·51개 최종 판정]
  D --> K{전환 확인 실패}
  K --> L[현재 수집 결과 보존·명시적 재생성·재검증]
  L --> E
```

백업 중 API와 다른 DB 연결·활성 실행이 0개임을 확인하고 공통 수집 세션 잠금을 보유했다. 수집의 원본·후보·실행 증거는 기존 저장 트랜잭션으로 함께 확정한다. 별도 빈 DB 복원은 단일 트랜잭션이며 기존 대상 DB에 역이관·초기화를 적용하지 않았다.

## 2. SPEC 대비 확인과 최종 대응표

검증 파일별 상세 위치는 [Step 32 대응표](step-32.md)에 있다. 아래는 당시 회귀와 후속 웹·복원·대상 환경 인수를 합친 최종 판정이다. 고정 외부 응답·실패 주입은 기존 경계 검증 근거이며, 이번 수집과 Step 33 연결 인수 및 Step 34 전환 수집은 실제 온통청년 호출이다.

| 번호 | 확인할 결과 | 최종 근거 | 판정 |
|---|---|---|---|
| T3-01 | 60개 원본 필드의 유일한 매핑과 비교 제외 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-02 | 단독·혼합 최고 등급과 NEW의 NULL | [Step 32](step-32.md) 회귀 | 충족 |
| T3-03 | 미분류 필드 HIGH, 정렬된 키와 상세 안내 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-04 | NULL, 누락, 공백, 배열과 중첩 객체 비교 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-05 | 조회수 제외와 수정 시각 LOW, 후보 규칙 유지 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-06 | 손상·차이 없음 HIGH와 기존 승인 검증 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-07 | 과거 스냅샷 기준 보존과 목록·상세 동일 분류 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-08 | 제목·유형·중요도 AND와 잘못된 query 거부 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-09 | 전체 후보의 세 정렬과 시간·UUID(고유 식별자) 동률 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-10 | 뒤쪽 중요 후보도 분류·필터 후 페이지 분리 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-11 | 0건·초과 페이지와 처리 후 마지막 페이지 복구 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-12 | 관리자 20/50/100과 기존 이력·누락·공개 계약 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-13 | 5,000건의 세 정렬 p95, SELECT 횟수와 메모리 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-14 | 상세 복귀와 새로고침의 전체 목록 조건 복원 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-15 | 잘못된 세션·저장소 오류와 신규+중요도 정리 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-16 | 현재 페이지만 선택, 이동·재조회 시 초기화 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-17 | 모달 확인·사유·중복 제출과 키보드 초점 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-18 | 1~100건, 중복·한 항목 오류의 전체 쓰기 차단 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-19 | 후보별 잠금·해시와 공개 UUID·조회수 보존 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-20 | 공통 거절 사유, 공개 보존과 동일 해시 재수집 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-21 | 혼합 결과, 집계 합과 뒤 후보 계속 처리 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-22 | 일괄·개별·수집의 경쟁과 중복 방지 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-23 | 잠금 시간 초과, 실제 교착과 재시도·뒤 후보 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-24 | 확정 응답 유실, 실제 프록시 100건·30초와 DB 무응답 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-25 | 현재 관측값과 원래 성공 구분, 탭 복귀와 모달 유지 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-26 | 인증·Origin과 64KiB·16KiB 경계 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-27 | Migration 보존과 실행 테이블 제약조건 | [Step 32](step-32.md) 회귀 + [Step 34](step-34.md) 전환·복원 + 이번 대상 적용 | 충족 |
| T3-28 | 시작 버튼 중복 방지와 완료 전 202·실행 ID | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 + 이번 대상 적용 | 충족 |
| T3-29 | 같은 requestId의 접수 전후 경쟁과 중복 방지 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-30 | 응답 유실, 재진입·타 경로·저장소 오류와 ID 보존 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-31 | 세 경로 잠금 선점과 CLI(명령줄 실행) 종료 코드 2 | [Step 32](step-32.md) 회귀 + 이번 대상 적용 | 충족 |
| T3-32 | 접수 쓰기 실패·확정 응답 유실·무응답과 외부 호출 차단 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-33 | 정책·반영 증거 원자성과 정상 시각·같은 runId 로그 | [Step 32](step-32.md) 회귀 + [Step 34](step-34.md) 전환·복원 + 이번 대상 적용 | 충족 |
| T3-34 | 실행 증거 쓰기 실패 시 정책·후보·조회수·누락 롤백 | [Step 32](step-32.md) 회귀 + [Step 34](step-34.md) 전환·복원 | 충족 |
| T3-35 | 외부·검증·변환·해시 실패의 상태와 NULL 집계 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-36 | 확정 응답 유실·무응답과 늦은 응답, 증거 복원 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-37 | 로그·롤백·잠금·연결 정리 실패와 무응답 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-38 | 세 저장 전 경계 강제 종료 후 중단·반영 구분 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-39 | COMMIT 후 강제 종료의 확정 집계 보존 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-40 | API 재시작 중 별도 CLI의 소유 세션과 상태 유지 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-41 | 오래된 행·PID 재사용·대응 행 없는 잠금 구분 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-42 | 종료·접수·정리 경쟁과 종료 로그 지연·DB 무응답 | [Step 32](step-32.md) 회귀 | 충족 |
| T3-43 | DB·잠금 확인 불가를 idle로 오인하지 않고 회복 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-44 | 최초 인증·탭 복귀, 통신 오류·401·429와 requestId 보존 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-45 | SQL·비밀값·HTML 비노출과 텍스트 표시 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |
| T3-46 | 기존 공개·관리자·개별 검수·이력·누락·CLI·Cron 유지 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 + 이번 대상 적용 | 충족 |
| T3-47 | 실행 요약을 포함한 백업을 별도 빈 DB에 실제 복원 | [Step 34](step-34.md) 전환·복원 + 이번 대상 적용·복원. Step 32 당시에는 미실행 | 충족 |
| T3-48 | 혼합 실행의 접수 시각·ID 정렬, 20/50/100·query·인증 | [Step 32](step-32.md) 회귀 + 이번 대상 적용 | 충족 |
| T3-49 | 과거 상세·페이지·선택 주소와 탭 복귀 상태 유지 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 + 이번 대상 적용 | 충족 |
| T3-50 | 실행 중 과거 상세 유지와 새 접수의 상세·첫 페이지 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 + 이번 대상 적용 | 충족 |
| T3-51 | 빈 기록·초과 페이지·없는 ID와 영역별 오류·재시도 | [Step 32](step-32.md) 회귀 + [Step 33](step-33.md) 웹 인수 | 충족 |

실제 승인·거절 저장, 부분 성공과 재조회는 Step 33의 실제 API·격리 DB 인수에서 충족했다. 이번 대상에서는 실제 후보의 선택·일괄 확인창·취소·상태 재조회로 최신 배포 연결을 확인했다. 운영 후보에 임의의 승인·거절 판정을 추가하지 않았다.

## 3. 실행 결과와 초기 실패

실제로 실행한 주요 명령(저장소 루트):

```bash
node .local/mvp3-step35/target.cjs before
npm run build --workspace apps/api
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml stop -t 120 api
node .local/mvp3-step35/backup.cjs before
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml build api web
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml run --rm --no-deps api npm run migration:show --workspace apps/api
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml run --rm --no-deps api npm run migration:run --workspace apps/api
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml run --rm --no-deps api npm run migration:show --workspace apps/api
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml up -d --no-deps --no-build --wait --wait-timeout 90 api web
node .local/mvp3-step35/target.cjs migrated
# 기존 API 재사용을 발견한 뒤 실제로 수행한 재생성
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml up -d --no-deps --no-build --force-recreate --wait --wait-timeout 90 api
node .local/mvp3-step35/collect.cjs
FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu node .local/mvp3-step35/browser.mjs monitor
node .local/mvp3-step35/target.cjs target-after-initial
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml stop -t 120 api
node .local/mvp3-step35/backup.cjs after
docker compose -p youth-kkultong -f compose.yaml -f compose.local.yaml up -d --no-deps --no-build --wait --wait-timeout 90 api
FONTCONFIG_FILE=/tmp/mvp3-step30-browser/fonts.conf LD_LIBRARY_PATH=/tmp/mvp3-step30-browser/libs/usr/lib/x86_64-linux-gnu node .local/mvp3-step35/browser.mjs final
node .local/mvp3-step35/target.cjs final
node .local/mvp3-step35/verify-final.cjs
git diff --check
```

`backup.cjs`는 API 중지와 다른 DB 연결 0·활성 실행 0을 확인한 뒤 `BACKUP_SOURCE_DB=youth-kkultong-db-1`, `BACKUP_SOURCE_API=youth-kkultong-api-1`, 고유 `BACKUP_DIRECTORY`로 기존 `node --test --test-reporter=spec apps/api/test/backup-restore.live.cjs`를 실제 호출했다. 전환 후 백업도 API 중지 → 검증 → 재시작 순서로 실행했다. `collect.cjs`는 실제 Compose `run --rm --no-deps --name youth-kkultong-step35-first-cli api node apps/api/dist/cli/import-policies.js`를 실행했다. 실제 관리자 인증정보는 기존 비공개 파일에서 메모리로만 읽었다.

| 검증 | 결과와 범위 |
|---|---|
| 빌드 | 호스트 API 빌드 및 Docker API·웹 빌드 성공 |
| 전환 전 백업·복원 | 1건 통과, 6개 테이블·전체 행·제약·인덱스·시퀀스·API·로그 일치 |
| 실제 외부 수집 | 2회 모두 종료 코드 0, SUCCESS/COMMITTED. 두 실행 모두 기록 보존 |
| 최종 수집 관측 | 실제 로그인 → 실행 중 → 시작 버튼 비활성 → 종료 및 정상 시각 확인 |
| 최종 웹 인수 | 중요도·상세 복귀·일괄 확인·상태 조회·기록 선택/주소 복원·390px·공개 탐색과 UUID 상세 |
| 전환 후 백업·복원 | 1건 통과, 실제 실행 2건 포함 전체 데이터·API·로그 일치 |
| 최종 상태 대조 | 실제 웹·DB·같은 runId 로그의 집계 및 정상 시각 일치, 단일 API·예약 유지 |

초기 실패를 최종 성공으로 바꾸지 않고 아래와 같이 구분했다.

1. 예약 로그의 ANSI(터미널 색상) 접미부를 JSON으로 읽던 로컬 확인기가 실패했다. JSON 객체 범위만 읽도록 수정하고 동일 DB·예약 정보를 다시 확인했다. 제품 코드는 바뀌지 않았다.
2. 첫 브라우저 시작은 기존 Chromium 공유 라이브러리 경로가 빠져 실패했다. 이미 설치된 라이브러리·폰트 경로를 지정해 재실행했다. 새 패키지를 설치하지 않았다.
3. 일반 Compose `up`이 기존 API 이미지 `sha256:ee4dc757e1ec33849afa130f1f75099ca4700c330d28d8755642eee8b7ea02f0`의 컨테이너를 다시 사용했다. 첫 CLI는 새 이미지였으므로 **당시 동일 이미지 전환 인수는 실패**다. 진행 중 CLI를 보존하고 API를 명시적으로 재생성했다. 이때 첫 브라우저 관측은 일시적 프록시 500으로 실패했고 원시 실패 파일을 보존했다. 재생성 후 같은 실행의 정상 종료를 재확인했으며, **API·CLI 이미지 일치를 수집 전에 검사하는 조건을 추가해 새 수집 전체를 다시 실행**했다. 두 실행 모두 정상 종료 기록으로 보존했다. [운영 지침](../OPERATIONS.md)의 재생성·이미지 대조 순서도 수정했다.

4. 배포 화면 사전 점검에서 상세 복귀 대기가 두 차례 실패했다. 목록의 제목과 상세 제목이 같아 로컬 확인기가 상세 이동 전에 뒤로 가기를 실행했고, 실패 화면의 URL은 `about:blank`였다. 상세 URL 도착과 목록 URL 복귀 대기를 추가한 뒤 최종 배포 화면에서 같은 사용자 흐름을 다시 검증했다.

5. 최종 백업의 첫 실행은 종료 직전 유휴 검사에서 다른 DB 처리 1건을 관측해 실패했다. 후속 실제 접속 조회는 0건이었으며 당시 처리 종류는 확인하지 못했다. 원래 묶음을 `after-initial-failed/`와 실패 로그로 보존하고, API 중지·연결 0·활성 실행 0을 다시 확인한 후 새 `after/`에서 같은 검증기를 재실행했다. 검증 조건과 테스트 기대값을 바꾸지 않았다.

원시 근거: `.local/mvp3-step35/`의 실행기·로그·JSON·캡처. 이번 검증은 실제 대상 서비스에 연결하며 응답 대체, DB 직접 업무 쓰기, 임의 정책 데이터 삽입을 사용하지 않았다.

## 4. DB 상태 변화

실제 읽기 전용 조회:

```sql
SELECT count(*)::int AS count,
       md5(coalesce(string_agg(to_jsonb(t)::text,'' ORDER BY id),'')) AS checksum
  FROM policies t;
SELECT count(*)::int AS count,
       md5(string_agg((to_jsonb(t)-'view_count'-'updated_at')::text,'' ORDER BY id)) AS checksum
  FROM policies t;
SELECT id,md5(to_jsonb(t)::text) AS checksum
  FROM policy_reviews t WHERE status<>'PENDING' ORDER BY id;
SELECT id,trigger,status,commit_outcome,result,failures,collected_at,finished_at
  FROM ingestion_runs ORDER BY accepted_at DESC,id LIMIT 5;
```

전체 행 해시는 동일 형식으로 6개 테이블에 적용했으며 지역 키는 `code`다. 첫 Migration 직후 모든 행 해시가 같았고, 수집 뒤 공개 조회수·갱신 시각과 원본·대기 후보의 정당한 변화는 별도로 비교했다. 공개 UUID·본문과 기존 완료·대체 이력 251건은 보존됐다.

| 테이블 (설명) | 전환 전 | 최종 |
|---|---:|---:|
| policies | 3,391 | 3,391 |
| source_policies | 3,963 | 4,063 |
| policy_reviews | 1,056 | 1,716 |
| ingestion_runs | 0 | 2 |
| regions | 537 | 537 |
| migrations | 4 | 4 |

설명: `policies` 공개 정책, `source_policies` 수집 원본, `policy_reviews` 검수·이력, `ingestion_runs` 실행 증거, `regions` 지역, `migrations` 적용 기록.

| id (실행 ID) | trigger (방식) | status / commit_outcome (종료 / 반영) | counts (확정 집계) |
|---|---|---|---|
| cefe1e41-28d4-4a1b-b5c1-34e8f09ebd56 | CLI | SUCCESS / COMMITTED | {"NEW": 100, "CHANGED": 633, "MISSING": 66, "UNCHANGED": 3264} |
| 39b4ca44-264e-4510-a633-3728eff2ee84 | CLI | SUCCESS / COMMITTED | {"NEW": 0, "CHANGED": 0, "MISSING": 66, "UNCHANGED": 3997} |

변경 테이블의 실제 SELECT 표본(각 최대 5행):

공개 정책: `id` 공개 UUID, `external_id` 외부 ID, `view_count` 조회수.

| id | external_id | view_count |
|---|---|---|
| 0003e52c-3586-44ce-894c-cc28a0b52660 | 20260918005400113452 | 162 |
| 0063f309-1388-425b-876e-1c9c0a6a6d70 | 20260408005400212625 | 299 |
| 0069defe-8fa4-4bf3-bc61-36eb06593025 | 20250718005400211391 | 405 |
| 006abb78-3a41-49fe-9e9a-e7f34ab97045 | 20250103005400210044 | 1972 |
| 0078d540-f085-4a79-afeb-328d0c6b5481 | 20250918005400211767 | 453 |

원본: `id` 원본 UUID, `last_collection_result` 마지막 판정, `missing_count` 연속 누락 횟수.

| id | last_collection_result | missing_count |
|---|---|---|
| 00074159-c834-42e3-b167-9953d196647d | UNCHANGED | 0 |
| 000b448e-50c0-46d6-8a69-7f87aadf6b6a | UNCHANGED | 0 |
| 0010aa15-bd04-4ab8-9b0a-60e5590b8fcd | UNCHANGED | 0 |
| 002bbdb3-bda7-4436-9bb3-30ed781bd6e2 | UNCHANGED | 0 |
| 00332b40-0f68-42f9-8606-b72447724496 | UNCHANGED | 0 |

검수: `id` 후보 UUID, `kind` 신규·변경 유형, `status` 처리 상태.

| id | kind | status |
|---|---|---|
| 0041dccf-8c2b-4dc6-96a6-c809a93e1448 | CHANGED | PENDING |
| 0074a4df-ccf8-4d31-a539-a4ac63e30cf9 | CHANGED | PENDING |
| 0090cdd2-231b-45f0-bc27-702e67f3f22d | CHANGED | PENDING |
| 00c9cc37-d43a-439b-aebc-fc4c37e2128d | CHANGED | PENDING |
| 013423a0-c26b-4618-a13a-1beeb63118fc | CHANGED | PENDING |

위 표본의 실제 SQL은 기존 복원 검증기의 `sampleRows`에서 실행했고 `backups/mvp3-step35-1796045204051/after/verification.json`에 전체 허용 필드와 결과를 보관했다. 실행 증거 표는 대상 DB의 직접 SELECT 결과다.

## 5. 입출력 타입과 실제 예시

API 계약 변경 없음. `packages/shared/src/admin-ingestion.ts`의 기존 타입:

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
| id | string | 최종 실행 ID | 39b4ca44-264e-4510-a633-3728eff2ee84 |
| status | IngestionRunStatus | 실행 결과 | SUCCESS |
| commitOutcome | IngestionCommitOutcome | DB 반영 여부 | COMMITTED |
| collectedAt | string | 마지막 정상 수집 시각 | 2026-11-30T13:42:56.311Z |
| result | IngestionRunResult | 확정 집계 | 아래 실제 응답 |

입력은 전체 수집 CLI이며 필터 인자 없이 실행했다. 실제 최종 응답의 `result`:

```json
{
  "counts": {
    "NEW": 0,
    "CHANGED": 0,
    "MISSING": 66,
    "UNCHANGED": 3997
  },
  "reviewCreatedCount": 0,
  "reviewSupersededCount": 0,
  "publicViewUpdatedCount": 3329
}
```

## 6. API 호출 결과

계약 변경은 없지만 실제 웹 로그인과 Next.js 프록시를 통해 검증했다.

| 요청 | 실제 결과 |
|---|---|
| GET /api/v1/health | 200 |
| 무인증 GET /api/v1/admin/ingestion/runs | 401 |
| 로그인 화면의 POST /api/v1/admin/auth/login | 정상 로그인 후 검수 목록 진입 |
| GET /api/v1/admin/reviews 및 중요도 조건 | 200, 실제 DB 후보와 화면 일치 |
| GET /api/v1/admin/reviews/:id | 200, 같은 중요도와 당시 비교 기준 |
| POST /api/v1/admin/reviews/batch-status | 200, 선택한 실제 후보의 현재 상태 확인 |
| GET /api/v1/admin/ingestion/status | 200, 실행 중·종료·마지막 정상 시각 및 DB와 일치 |
| GET /api/v1/admin/ingestion/runs 및 /:id | 200, 목록·선택 상세·같은 ID 집계 일치 |
| POST /api/v1/policies/search 및 공개 상세 | 200, 실제 제목·UUID·브라우저 결과 일치 |

## 7. 화면 확인

최신 빌드의 http://localhost:3000 을 실제 Chromium으로 확인했다. 브라우저의 성공 체크와 HTTP 상태는 `browser-monitor.json`, `browser-final.json`에 있다.

| 화면 | 비공개 캡처 위치 | 확인 내용 |
|---|---|---|
| 실제 수집 진행·종료 | `.local/mvp3-step35/collection-running.png`, `collection-complete.png` | 진행 중 중복 차단, 종료·확정 집계 |
| 일괄 검수 확인 | `.local/mvp3-step35/batch-confirm.png` | 실제 후보 선택, 확인창·취소 |
| 중요도 목록 | `.local/mvp3-step35/review-importance.png` | 중요 필터와 실제 목록 |
| 수집 기록 | `.local/mvp3-step35/ingestion-final.png`, `ingestion-mobile.png` | 선택 주소 복원, 정상 시각, 390px |
| 공개 탐색 | `.local/mvp3-step35/public-mobile.png`, `public-detail-mobile.png` | 실제 공개 카드·UUID 상세 |

## 8. 운영 상태, 복원 위치와 남은 범위

- API·CLI 이미지: `sha256:a0b74b96bbae7c408901f9d4c5f8be65d55e9e91de639cddee6be19bc4dbee43`. 웹 이미지: `sha256:4c1b5be865265e3f5a90cd141c2cd55aab69739ae477c2e9fc45f825f467fe3d`.
- API 1개, 기존 DB·로그 볼륨과 관리자 자격 유지. 예약 활성 `true`, 매일 한국 시간 04:00, 다음 등록 시각 `2026-12-01T04:00:00.000+09:00`. 예약 시각까지 기다리는 검증은 수행하지 않았으며 실제 Cron 실행·경쟁은 Step 31, 이번에는 실제 등록 로그와 단일 인스턴스를 확인했다.
- 전환 전 복구 지점: `backups/mvp3-step35-1796045204051/before/`.
- 실행 증거 포함 최종 백업: `backups/mvp3-step35-1796045204051/after/`.
- 두 백업 모두 `verification.json`의 PASS 및 `SHA256SUMS` 검증 성공. 6개 테이블의 전체 행·해시·제약·인덱스·Migration 시퀀스·원본/복원 API·로그가 일치했다. 복원용 임시 자원은 검증기에서 정리했다. 백업 폴더 700·파일 600과 Git 제외를 유지한다.
- 오류 확인·반영 불명·빈 DB 복원 절차는 [OPERATIONS 4~5절](../OPERATIONS.md)에 있다. 원래 이미지도 `youth-kkultong-step35-before-api:835c00d`, `youth-kkultong-step35-before-web:835c00d`로 보존했다.
- 필수 미실행과 미해결 실패 없음. 기존 회귀의 실제 외부 호출·모의 응답·장애 주입 경계는 각 선행 리포트를 유지한다.
- 별도 후속 검토: 기존 정지된 `youth-kkultong-postgres-1`을 Compose가 고아 컨테이너로 안내했다. 이번 대상 DB는 `youth-kkultong-db-1`이고 기존 보관 자원은 삭제하지 않았다.
- 이번 변경 파일은 PLAN·SUMMARY·OPERATIONS·Step 32 대응표·이 리포트다. 제품 소스·API·DB 계약·SPEC 변경 없음. 커밋은 실행하지 않았다.

## 9. 추천 커밋

- `docs(mvp3-step35): 대상 환경 전환과 최종 인수 결과 기록`
