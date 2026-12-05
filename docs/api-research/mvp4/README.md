# MVP4 API 조사 자료

온통청년·복지로 중앙부처·정부24 통합 설계를 위한 조사 문서와 근거 자료다. PRD·ARCHITECTURE·SPEC·PLAN을 확정한 설계 문서와는 구분한다.

## 읽는 순서

1. [COMPARISON-RESULT.md](COMPARISON-RESULT.md): 세 출처 비교, 중복 탐지 실험, 스키마·운영 영향과 후속 논의 사항.
2. [BOKJIRO-RESULT.md](BOKJIRO-RESULT.md), [GOV24-RESULT.md](GOV24-RESULT.md): 실제 수집 범위와 출처별 분석 결과.
3. [BOKJIRO-RESEARCH.md](BOKJIRO-RESEARCH.md), [GOV24-RESEARCH.md](GOV24-RESEARCH.md): 실측 전 공식 명세·현행 코드 조사. 실측 결과와 다르면 결과 문서의 관측 범위를 먼저 확인한다.
4. 기존 온통청년 [RESULT.md](../RESULT.md), [RESULT-2.md](../RESULT-2.md): 기존 위치를 유지한 기초 조사.

## 파일 배치

```text
docs/api-research/
├── RESULT.md, RESULT-2.md, official/, samples/, local/  # 기존 온통청년 자료
└── mvp4/
    ├── README.md
    ├── BOKJIRO-RESEARCH.md
    ├── BOKJIRO-RESULT.md
    ├── GOV24-RESEARCH.md
    ├── GOV24-RESULT.md
    ├── COMPARISON-RESULT.md
    ├── bokjiro/
    │   ├── official/  # 공식 문서
    │   ├── raw/       # 수집 XML 원문
    │   ├── parsed/    # 파싱한 응답
    │   └── local/     # 호출 장부·분석 결과·검증
    ├── gov24/
    │   ├── FIELD-ANALYSIS.md
    │   ├── official/
    │   ├── raw/
    │   └── local/
    └── comparison/    # 출처 간 비교 JSON·CSV·검증 결과

scripts/api-research/
├── 기존 온통청년 조사 스크립트
└── mvp4/
    ├── bokjiro/       # collect.py, analyze.py, verify.py, test_safety.py
    ├── gov24/         # fetch.py, analyze.py, verify.py, test_research.py
    └── comparison/    # analyze.py, verify.py
```

## 저장 자료로 재분석

아래 명령은 저장소 루트에서 실행한다. 저장된 자료를 읽어 분석 결과를 재생성하며 외부 API를 호출하지 않는다. 통합 비교는 기존 `backups/`의 검증된 DB 백업과 설치된 `pg_restore`가 필요하다.

```bash
python3 scripts/api-research/mvp4/bokjiro/analyze.py
python3 scripts/api-research/mvp4/gov24/analyze.py
python3 scripts/api-research/mvp4/comparison/analyze.py
python3 scripts/api-research/mvp4/comparison/verify.py
```

복지로·정부24의 `verify.py`도 저장 자료만 검증하며, 인증키 비노출 검사에 로컬 `.env`를 사용한다. 수집용 `collect.py`·`fetch.py`는 호출 장부·중단 상태·기존 원문을 보존해야 하므로 새 실시간 수집과 오프라인 재분석을 구분한다. 이번 정리에서 새 수집은 수행하지 않았다.

## 이동과 보존

2026-12-05에 루트의 조사 문서 5개, 출처별 근거 자료, 조사 스크립트를 위 위치로 모으고 문서 링크·실행 경로·생성 색인을 맞췄다. 수집 원문·공식 자료·호출 장부는 바이트를 보존했다. 기존 온통청년 자료, 제품 코드와 설계 문서, DB 백업은 이동하지 않았다.

`.gitignore`는 기존 온통청년 자료와 복지로 로컬 근거 자료, `scripts/`·`backups/` 제외를 유지한다. 정부24는 해당 폴더의 `.gitignore`로 `raw/`, `local/`, `official/`을 제외한다. 이 폴더의 조사 문서와 통합 비교 산출물은 기존처럼 Git에서 확인할 수 있다. 원문·스크립트까지 다른 환경으로 전달하려면 제외된 로컬 파일도 별도로 포함해야 한다.

## 정리 후 확인 결과

| 확인 항목 | 결과 |
|---|---|
| 수집 원문·공식 자료·호출 장부·수집 완료 기록 | 186파일이 이동 전후 SHA-256 일치 |
| 복지로·정부24 오프라인 검증 | 각각 20/20, 25/25 통과 |
| 기존 안전장치 검사 | 복지로 10/10, 정부24 6/6 통과 |
| 통합 비교 재현 | 분석 산출물 16파일 바이트 동일, 입력 101파일 해시 일치 |
| 통합 비교 독립 계산 | 50,425,901개 행 조합, 유사도 8개 기준의 후보 수 모두 일치 |
| 경로·문법 확인 | 문서 내 로컬 참조 115개와 조사 스크립트 10개 확인 |
| 운영 영향 | 외부 API 호출·운영 DB 변경 없음, 제품 코드·기존 설계 문서 변경 없음 |

출처별 상세 검증 결과는 `bokjiro/local/verification.json`, `gov24/local/verification.json`, 통합 비교 검증 결과는 `comparison/verification.json`에 있다. 재분석은 파생 자료의 경로 색인·분석 시각을 갱신하며 원문과 호출 장부는 유지한다.
