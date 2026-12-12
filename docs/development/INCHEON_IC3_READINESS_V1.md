# INCHEON IC3 — 실데이터 적재 준비 V1 (2026-12-12)

브랜치 `feat/ejip-incheon-ic3` (`origin/main` 6b24276 + IC2 b6c1f5d cherry-pick + IC3 수정).
운영 DB 쓰기 0 · main 병합 0 · Production 배포 0.

## 목적

IC2 코드를 G8 공통 수집 엔진에 연결하고 실적재 GO/NO-GO를 판정한다.

## 분석 — MOLIT 지역코드 실측

DB 접속 없이 30회 조회 + 드라이런 22회.

| 질의 | 결과 |
| --- | --- |
| 구코드 28110·28140·28260 (200606, 202605, 202608) | 전부 정상 응답 0건 |
| 신코드 28125·28155·28275·28290 (200606·201506·202605·202608) | 과거 이력 포함 정상 데이터 |
| 신코드 행의 aptSeq 접두사 | 구코드 유지(28110-, 28140-, 28260-) |
| 구 남구 28170 (200606) / 미추홀 28177 (200606) | 0건 / 184건 |
| Wave 1 7개 코드 (202605) | 정상(옹진 28720은 0건) |

IC2의 "202606 이하는 구코드" 가정은 틀렸다. 그대로 적재했다면 개편 4개 구의 과거 이력이 빠지고
0건이 `EMPTY_VALID`(거래 없음)로 남았을 것이다.

법정동: `백석동` 거래는 검단구(28290)로 온다. IC2의 서해구 매핑을 정정했다.
`시천동`은 거래 표본이 없어 **미검증**(서해구 매핑 유지). 수집은 신코드를 직접 쓰므로 영향 없다.

## 구현

- `incheon-ic1-plan.ts` — Wave 2를 신코드 전체 기간으로 변경. 구코드는 계획·실행·롤백에서 거부.
- `incheon-ic3-runner.ts` — 승인 게이트, G8 분산 락, `sync_task_queue` 체크포인트, 커버리지 기록.
  현재 진행 월과 검토 대기 셀은 `COMPLETE`로 남기지 않는다.
- `molit-central-quota-bridge.ts` — 백필 프로세스용 옵션(BACKFILL 우선순위 고정, 당일 리셋 확인 필수,
  요청 상한)과 프로세스 한정 주입점. 옵션을 쓰지 않는 운영 route의 동작은 같다.
- `scripts/incheon-ic1-apply.ts` — 기본 `PLAN_ONLY`. 파일 쿼터 원장·파일 체크포인트 제거.
- `scripts/incheon-ic1-dryrun.ts --live-sample` — 11개 구 직전 완료 월 드라이런.
- G8 레지스트리 항목 11개(`publicEnabled`·`autoSyncEnabled`·`cronRegistered` 전부 false).

중복 방지는 3중이다: 셀 락, 체크포인트, 거래 자연키 unique + `skipDuplicates`.
행 쓰기 자체에는 fencing이 없다.

## 계획 규모 (추정)

| | 셀 | MOLIT 호출 | 행 |
| --- | --- | --- | --- |
| 매매 2006-01~2026-12 | 2,772 | 약 2,911 | 약 60만 |
| 전월세 2025-01~2026-12 | 264 | 약 304 | 약 11만 |

DB 크기: 현재 3,696MB. 운영 실측 행당 약 617B(매매)·561B(전월세) 기준 약 0.4GB 증가.
2026-12-12 KST 기준 인천 거래·전월세·커버리지 행은 0건.

## 테스트 결과

- `tsc --noEmit`: FAIL_EXISTING_SCRIPT_ERRORS (기존 `scripts/`·`tmp/`만, IC3 파일 오류 0)
- eslint(변경 파일): 통과
- `src/lib/sync` + `src/lib/region`: 315개 중 통과 292, 실패 20, skip 3.
  실패 20개는 `origin/main` 사본에서도 이름까지 동일(공개 스위치·cron 개수 기대값이 오래됨).
- `npm run build`: 통과
- 드라이런(202611): 22회 호출, 11개 구 매매·전월세 전부 COMPLETE/EMPTY_VALID, 검토 후보 0, 쓰기 0

**미검증**: `--apply` 경로(중앙 예약·락·체크포인트의 실제 DB 쓰기)는 한 번도 실행하지 않았다.

## GO / NO-GO

- 파일럿(1개 구 × 1개월): **조건부 GO** — 아래 조건 충족 후 승인 필요.
- 전체 적재: **NO-GO** — 파일럿 검증 전.

파일럿 조건
1. DB 재개 후 첫 매매 cron(04:00 KST) 정상 실행 확인. 마지막 커버리지 기록은 2026-12-07 01:21 UTC.
2. 당일(KST) `APT_SALE` 원장의 `provider_reset_confirmed = true` (아니면 실행기가 거절한다).

```powershell
$env:ALLOW_PROD_DB_WRITE='1'; $env:IC1_WAVE1_APPLY_APPROVED='1'; npx tsx scripts/incheon-ic1-apply.ts --wave=wave1 --mode=sale --lawd=28177 --from=202611 --to=202611 --max-calls=5 --apply
```

기대: 약 200행 insert, 커버리지 1셀, 체크포인트 COMPLETE. 같은 명령 재실행은 호출 0.

## 알려진 문제

- 대량 적재한 KST 날짜는 부산 일간 리포트가 백필로 판정되어 보류된다(`daily-read.ts`).
- 인천 Cron·단지 마스터·좌표가 없다. 적재 후 데이터는 갱신되지 않고 공개되지 않는다.
- 롤백: `tmp/incheon-ic1-apply/manifests/<runId>.json`의 셀과 실행 시간창의 `created_at`으로 한정한다.
  삭제는 별도 승인 대상이다.

## 다음 STEP

파일럿 승인 → 결과 검증 → Wave 1 → Wave 2 → 마스터/좌표 → Cron → 공개 검토.

## 파일럿 실행 결과 (2026-12-12 11:08 KST) — PILOT_PASS

- 셀: 미추홀구 `28177` / `202611` / 아파트 매매, 1셀. 실행기 `scripts/incheon-ic1-apply.ts` (G8.6 반영 `b7166c1`).
- 신규 거래 202건(취소 3건 포함, 층·aptSeq 누락 0, 100개 단지). 소스 totalCount 202 = fetched 202.
- MOLIT HTTP 2회: 제공자 값 갱신 표본 1(중앙 예약 BACKFILL) + 셀 1. 상한 5회.
- 원장: `APT_SALE` consumed 993→995, 제공자 잔여 2,538→8,962(최신 응답 반영), 전체 원장 `backfill_calls_used` 0→2, 보호 예산 2,000 위 여유 6,963.
- 커버리지 `COMPLETE` 1행, 작업 큐 `SALE:28177:202611` `COMPLETE`, 락 0, 자연키 중복 0, 마스터 생성 0.
- 롤백 대상: `tmp/incheon-ic1-apply/manifests/ic3-wave1-sale-1797041287430-d24bd2.json` + `.row-ids.json`(id 5448512~5448713, 202건). 삭제는 하지 않았다.
- 재실행: 처리 0셀, HTTP 0회, 거래·커버리지·큐·원장 변화 0.
- 부산·서울·경기 거래 수 변화 0, 검색 API 정상, Cron 23개 무변경.
- 한계: 인천 단지 마스터가 없어 검색에 나오지 않는다(미추홀 검색 결과 0). 거래 행 INSERT 시 락 소유권 재검증은 여전히 없다.
