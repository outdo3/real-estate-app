# INCHEON IC4 — G8.6 운영 안정화 · 마스터 준비 · Wave 1 계획 V1 (2026-12-12)

브랜치 `feat/ejip-incheon-ic3` (IC3 파일럿 `658ff9b` 위). 운영 DB 쓰기 0 · Production 배포 0 · main 병합 0 · Cron/환경변수 변경 0.
이번 단계의 외부 호출(읽기 전용): MOLIT 약 2회(셀 재조회), Kakao 34회(좌표 표본 20 + 지명 표기 확인 14).

## 1. G8.6 운영 배포 준비

### 운영 런타임에 닿는 파일(이것만 배포 영향이 있다)
| 파일 | 변경 | 운영 영향 |
|---|---|---|
| `molit-central-quota-bridge.ts` | 백필 옵션, Preview 미계측 호출 차단, 모드 오타 경고 | Production: 없음. Preview: 라이브 MOLIT 차단 |
| `national-prisma-stores.ts` | 오퍼레이션 잔여량을 최신 응답으로 갱신, 스냅샷 읽기 | OBSERVE 기록값만 달라짐(판정에 쓰이지 않음) |
| `molit-quota-drift.ts` (신규) | 순수 함수 | 없음 |
| `sale-sync-core.ts`, `rent-sync-core.ts` | `beforeWrite` 훅(옵션 없으면 호출 안 함) | 없음 — Cron은 옵션을 넘기지 않는다 |
| `daily-observation.ts`, `daily-read.ts` | 백필 판정 모집단에서 인천 제외 | 부산 일간 리포트의 보류 판정만 달라짐 |
| `incheon-ic1-readiness.ts` | 상수(위 `daily-observation`이 import) | 없음 |

나머지(러너·적재 CLI·마스터 시드·일정·감사 스크립트·테스트·문서)는 어떤 앱 라우트도 import하지 않는다(grep 확인).

### 확인한 것
- 인천 11개 현행 코드와 구코드 3개는 `app/search/map/detail/report/stats/supply/sitemap/seoIndex/cronSync` 전 축에서 닫혀 있다(테스트로 고정). `publicEnabled/autoSyncEnabled/cronRegistered`는 false.
- Cron 23개와 `vercel.json`은 변경 없음. 운영 환경변수 변경 없음. 스키마·migration 없음.
- 오래된 응답이 새 응답을 덮어쓰지 않는다: 오퍼레이션 원장은 `nowMs < providerReportedAt`이면 갱신하지 않는다(테스트 `nextOperationProviderRemaining`). 동시에 같은 값이 겹쳐도 한 번에 한 응답만 반영한다.
- 보호 예산: 백필 예약은 `LEAST(원장 잔여, 제공자 잔여) − 호출 ≥ 2,000`, 실행기 사전 점검은 `호출 상한 + 500` 여유를 요구한다.

### 제안하는 배포·롤백 순서(이번 단계에서는 하지 않음)
1. 승인 후 이 브랜치를 main에 병합(Vercel이 Production 배포). 인천 코드는 공개 축이 모두 닫혀 있어 동반 배포돼도 노출이 없다.
2. 다음 날 04:00~10:00 KST Cron 이후 확인: 부산 48셀 COMPLETE, 원장 `consumed ≈ 셀 수`, `APT_SALE` 잔여가 마지막 응답 값으로 갱신, `error_logs` 0, `scripts/audit-molit-quota-drift.ts` 불일치가 작음.
3. `/report/daily/<오늘>`이 렌더링되는지 확인.
4. 롤백: Vercel에서 직전 Production 배포(`dpl_DKLMcSKWX7fYj7wstXvF2mwWjmRa` 계열)로 즉시 롤백. DB·환경변수·Cron을 바꾸지 않았으므로 되돌릴 데이터가 없다. Preview에서 라이브 MOLIT가 필요하면 그 브랜치에 `MOLIT_PREVIEW_LIVE_ALLOWED=1`.

### 위험
- Preview 배포에서 라이브 MOLIT 조회가 막힌다(의도). Preview 빌드 중 정적 생성이 MOLIT를 부르는 페이지는 Preview에서만 오류 자리표시자가 나올 수 있다(b7166c1 Preview 빌드는 성공).
- OBSERVE 기록의 `provider_reported_remaining`이 이제 최신 응답을 따른다. 제공자가 일시적으로 낮은 값을 보고하면 그 순간은 낮게 보이지만 다음 응답에서 회복한다.

## 2. 인천 단지 마스터 준비 (구현 · DB 쓰기 없음)

기존 서울·경기 시드 계약을 인천 인자로 옮겼다(새 시스템 아님): `scripts/national-backfill/incheon-master-seed-logic.ts`(순수) + `incheon-master-seed.ts`(계획 전용, apply 없음).

파일럿 202건 분석(읽기 전용):
| 항목 | 값 |
|---|---|
| 거래 행 / 고유 aptSeq | 202 / 100 (전부 접두사 28177) |
| 이름·법정동 변형, 지번 누락 | 0 / 0 / 0 |
| 마스터 후보 판정 | SEED_READY 100, REVIEW 0 (도로명주소 없음 1건은 표시 플래그) |
| 법정동코드 | 100건 모두 5자리 |
| 현재 마스터 | 0 → 연결률 0% (거래 202행 전부 미연결) |
| 적용 시 연결률 | 100% (aptSeq 일치로만 연결, 이름으로 연결하지 않음) |
| 좌표 표본 10건 | 10건 모두 정방향 필지 단일 일치 + 역지오코딩 일치(exact), 호출 20회 |
| 계획 해시 | `1a545b77…` (100개 create) |

설계 결정:
- `master.sggCd` = 거래가 조회된 현행 코드, `aptSeq`는 원천 그대로. 개편 전 단지는 접두사가 구코드(28110·28140·28260)로 남는다. 접두사가 구코드면 **승계 구 셀에서 조회된 경우만** READY, 아니면 REVIEW. 같은 aptSeq가 다른 구 셀에 나오면 REVIEW.
- 좌표는 VERIFIED일 때만 저장. 아니면 null + `geocodeQuality`('failed'=확정 실패, null=미시도)로 상태를 남긴다. 좌표를 만들어 넣지 않는다.
- Kakao는 개편 신설구 명칭(제물포구·영종구·검단구)을 신·구 질의 모두에 반환한다. `서해구`는 표본 지번이 없어 확인하지 못했다(미검증).
- **공개를 열 때 반드시 고칠 곳**: aptSeq 접두사로 공개 게이트를 판정하는 소비자 4곳 — `api/apt/[name]/route.ts`, `api/apt/[name]/verify/route.ts`, `compare-v2/resolve-seeds.ts`, `report/compare-read.ts`. 구코드 접두사 단지가 막히지 않도록 `incheonGateLawdCdsForAptSeqPrefix`로 바꾼다(헬퍼·테스트 준비됨, 연결은 공개 단계).

아직 없는 것(승인 대상): 마스터 apply 러너(create-only + 적용 기록 + 롤백 산출물, 경기 러너와 같은 구조), 인천 Preview 공개 스위치와 검색·지도 QA.

## 3. Wave 1 남은 셀과 계획

실제 DB 커버리지 기준(`scripts/incheon-ic1-wave1-plan.ts`, 읽기 전용): 완료 매매 1셀(`28177/202611`).

| | 남은 셀 | 예상 호출 |
|---|---|---|
| 매매 2006-01~2026-12 (7구) | 1,763 | 약 1,852 |
| 전월세 2025-01~2026-12 (7구) | 168 | 약 194 |

일일 상한 공식: `usable = 제공자 잔여 − 2,000(Cron 보호) − 500(여유) − 오늘 남은 Cron 예상`, `dailyCap = min(usable × 0.5, 3,000)`.
`× 0.5`는 G8.6에서 제공자가 일시적으로 낮은 값을 보고한 적이 있고 출처 불명 소비자가 있을 수 있어서 둔 여유다. Cron 사용 패턴: 매매 약 1,000회/일(04:00~10:00 KST), 전월세 약 130회/일 — 그래서 **10:30 KST 이후(Cron 종료 후)** 에 실행해 forecast를 0으로 둔다.
오늘 값(`APT_SALE` 잔여 8,962): usable 6,462 → 매매 일일 상한 3,000.

배치(월 단위로 묶고 배치당 ≤ 450회, 매매와 전월세는 오퍼레이션 쿼터가 따로라 별도 일):
| 배치 | 내용 | 셀 | 예상 호출 |
|---|---|---|---|
| W1-S1-01 | 최근 매매 2025-01~2026-12 | 167 | 176 |
| W1-R1-06 | 전월세 2025-01~2026-12 | 168 | 194 |
| W1-S1-02 | 과거 매매 2019-12~2024-12 | 427 | 449 |
| W1-S1-03 | 과거 매매 2014-11~2019-11 | 427 | 449 |
| W1-S1-04 | 과거 매매 2009-10~2014-10 | 427 | 449 |
| W1-S1-05 | 과거 매매 2006-01~2009-09 | 315 | 331 |

권장 진행: 1일차 `S1-01` → `R1` → 결과 확인 → `S1-02`, 2일차 `S1-03~05`. 배치마다 실행기를 `--from/--to --lawd` 없이 월 범위만 지정하고 `--max-calls 450`으로 돌린다. 각 배치 뒤 확인: 커버리지 셀 수, 검토 후보 0, 원장 잔여, 부산 리포트.
중단: 호출 상한, 사전 점검 실패(여유 < 상한+500, 오래된 제공자 값, 소비 진행), 연속 오류 5회, 락 상실. 재시작은 `sync_task_queue` 체크포인트(COMPLETE 건너뜀, FAILED만 재시도).

## 4. 부산 일간 리포트 보호

`daily-read.ts`는 백필 판정 모집단을 "그날 새로 확인된 전체 행"으로 잡아, 인천 과거 이력(2006~)이 들어오는 날 부산 리포트를 TOO_MANY_MONTHS로 보류했다. 이제 모집단에서 **인천 11개 코드 행만** 뺀다(`BACKFILL_POPULATION_EXCLUDED_LAWD_CODES`).
- 부산 행은 발행 집계(busan/valid)에 인천이 섞이지 않으므로 부산 리포트 내용은 그대로다. 부산·서울·경기 행이나 지역을 모르는 행의 백필은 여전히 보류한다.
- 검증: 오늘 관측창을 읽기 전용으로 대조 — 전체 3,464건, 인천 제외 3,262건(차이 202 = 파일럿). 순수 규칙 테스트 2개 추가.
- 서울·경기 대량 적재일의 보류는 이번에 바꾸지 않았다(범위 밖, 같은 방식으로 확장 가능).

## 5. 분산 락 쓰기 시점 보완

한계: 거래 INSERT 직전에 락 소유권을 확인하지 않았다. 이제 매매·전월세 코어가 첫 쓰기 앞에서 `beforeWrite` 훅을 호출하고, 실행기는 그 훅에서 `renew`(owner·fencing token·만료 검증 + 임대를 TTL만큼 다시 연장)를 한다. 실패하면 **아무것도 쓰지 않고** 멈춘다(`LOCK_LOST_BEFORE_WRITE`, 재시도 횟수 불변, 셀은 PENDING).
- 락 만료 후 이전 실행자가 계속 쓰는 경우, 다른 실행자가 같은 셀을 선점한 경우를 테스트로 확인.
- 남은 한계(정직하게): 검사와 INSERT는 한 트랜잭션이 아니다. 임대가 쓰기 시작 시점부터 5분 남으므로, 검사~INSERT 사이에 5분 넘는 정지가 있어야 깨진다. 최종 방어는 거래 자연키 unique + `skipDuplicates`와 종료 시점 `completeWithFencing`이다.
- 운영 Cron은 훅을 쓰지 않는다(옵션 미전달).

## 6. 테스트·빌드

- `src/lib/{sync,region,report}` + `scripts/national-backfill` 테스트: 626개 중 통과 601, 실패 22, skip 3. `origin/main` 사본은 581개 중 실패 22 — **실패 이름이 완전히 동일**(기존 실패, 이번 변경으로 늘지 않음). 신규 테스트 45개 통과.
- `tsc --noEmit`: 오류 41개, 이전과 동일(기존 `scripts/`·`tmp/`). eslint(변경 파일) 통과. `npm run build` 통과.

## 7. 다음 실제 실행 지시(승인 필요)

1. G8.6(+인천 준비 코드) Production 배포 승인 → 다음 날 Cron 확인.
2. Wave 1 `S1-01` + `R1` 실행(10:30 KST 이후, `--max-calls 450`).
3. 마스터 apply 러너 구현 → 100개 단지 파일럿(좌표 포함) → Preview 검색·지도 QA 후 공개 검토.
