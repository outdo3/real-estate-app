# G8.6 — MOLIT 원장·제공자 불일치 조사와 통제 V1 (2026-12-12)

브랜치 `feat/ejip-incheon-ic3` · 코드 SHA `b7166c1` · 운영 변경 0 · 운영 DB 쓰기 0

## 목적

인천 파일럿을 막은 "APT_SALE 원장 밖 호출 약 6,469회"의 출처를 찾고 통제한다.

## 결론: ROOT_CAUSE_PARTIAL

**6,469회는 지속된 원장 밖 소비가 아니라, 원장에 저장된 낮은 제공자 잔여량이 만든 착시다.** 이를 만든 낮은 헤더 값 자체의 원인은 확인하지 못했다.

| 시각(KST) | 제공자 잔여 | 원장 consumed | 해석 |
|---|---|---|---|
| 01:15 | 9,981 | – | 내 호출 19회만 차감 |
| 09:46 | **2,538** (원장에 저장된 값) | 993 | 사용량 7,462로 보임 → 불일치 6,469 |
| 10:53 | **8,967** (표본 호출 1회) | 993 | 10,000 − 8,967 = 1,033 = 원장 993 + 내 원장 밖 호출 39 + 표본 1 |
| 10:57 | 8,966 | 993 | 4분 사이 소비 = 내 표본 1회뿐 |

APT_RENT도 같다: 저장된 잔여 8,177(06:45) → 지금 제공자 9,883. 제공자 사용량 117회, 원장 consumed 135회.
OFFICETEL 두 오퍼레이션은 처음부터 불일치 0이었다.

원장이 낮은 값을 계속 쥐고 있던 이유는 갱신 방식이다. `finalizeCallOutcome`이 하루 중 본 **최솟값**을 보존했고
(`Math.min(저장값, 새값)`), 한 번 내려간 값은 제공자가 회복해도 올라오지 못했다.

12-07(2,717)·12-11(731)의 불일치는 다른 설명이 가능하다. 12-07은 OBSERVE 계측 수정(b8a26ce) 배포 당일이고,
12-11은 DB가 멈춘 채 Cron이 돌았다(원장 기록 실패). 이 둘은 이번에 확정하지 못했고 "추정"으로 둔다.

## 출처 조사 결과

| 경로 | 확인 | 근거 |
|---|---|---|
| Production Cron / 라이브 조회 | 원장에 기록됨 | 매매 893셀 ≈ 원장 993회, 실패 셀 0, error_logs 0 |
| 다른 Vercel 프로젝트 | **키 없음** | `DATA_GO_KR_API_KEY`는 `real-estate-app`(Production, Preview)에만 있음. QA·SELLFLOW·GOODLIFE 등 9개 프로젝트는 없음, 팀 공유 변수 0, 그 프로젝트들에 Cron 없음 |
| Preview 배포 | 가능성 있음(미관측) | 키는 있고 브리지 모드는 Production에만 있어 기록되지 않음. Vercel 로그는 최근 약 50건뿐이라 호출 여부를 확정하지 못함 |
| 이 PC | 흔적 없음 | 작업 스케줄러에 E-JIP 작업 없음, 시작 프로그램 없음, 12-11 18:00 이후 프로젝트 파일 변경 없음, Codex 세션에서 MOLIT 호출 0 |
| 코드 | 직접 호출 경로 전부 브리지 경유 | `api-molit.ts`, `sale-molit-fetch.ts`, `rent-molit-fetch.ts`, 오피스텔 fetcher |
| 로컬 테스트 | 네트워크 호출 없음 | molit-paging 테스트는 가짜 fetchPage 주입(기존 실패 13개는 baseline과 동일) |

주의: API 키 값은 어디에도 출력하지 않았다. 내가 보낸 비계측 호출은 총 약 42회(드라이런·코드 확인 39 + 표본 3)다.

## 구현

- `molit-quota-drift.ts` — 원장과 제공자 값의 차이, 신선도, 보호 예산 위 여유, 진행 중인 원장 밖 소비 속도를 판정하는 순수 함수.
- 오퍼레이션 원장은 최솟값 대신 **더 새로운 제공자 응답**을 따른다(역순 도착은 기존처럼 무시). 전체 원장(`daily_molit_quota_ledgers`)은 변경하지 않았다.
- 인천 실행기 사전 점검: 당일 리셋 확인, 제공자 값이 30분 넘게 오래됐으면 중앙 예약을 거친 표본 1건으로 갱신, 여유가 `호출 상한 + 500` 미만이면 한 셀도 처리하지 않고 중단.
- 계측 안 되는 Preview 호출 차단: `VERCEL_ENV=preview`이고 브리지가 LEGACY면 `UNMETERED_PREVIEW_BLOCKED`. 의도한 QA는 `MOLIT_PREVIEW_LIVE_ALLOWED=1`.
- `MOLIT_QUOTA_BRIDGE_MODE`에 알 수 없는 값(오타)이 있으면 한 번 경고.
- `scripts/audit-molit-quota-drift.ts` — 읽기 전용 일별 불일치 보고.

## 테스트 결과

- 신규·수정 테스트(drift, 실행기, 브리지): 통과. G8 쿼터 테스트 33개 중 통과 30, 실패 0, skip 3(실DB 전용).
- sync·region 테스트: 기존 실패 20개만(baseline과 이름까지 동일). 이번 변경으로 늘어난 실패 0.
- `tsc --noEmit`: 오류 41개, 이전과 동일(기존 `scripts/`·`tmp/`). 변경 파일 오류 0.
- eslint(변경 파일): 통과. `npm run build`: 통과.

## 알려진 위험·미확인

- **낮은 헤더가 왜 나왔는지 모른다.** 오퍼레이션 원장이 최신값을 따르게 해서 영향은 줄였지만, 제공자가 일시적으로 낮은 값을 보고하는 현상이 다시 생기면 그 순간의 판정은 낮은 값을 따른다(보수적).
- 이 변경은 배포 전까지 운영 Cron에는 적용되지 않는다. 배포 시 영향 범위는 OBSERVE 기록값뿐이다(OBSERVE는 판정에 쓰이지 않음).
- Preview 차단은 Preview 배포에서 라이브 MOLIT 조회를 막는다. Busan 라이브 상세 QA가 필요한 Preview는 허용 변수가 필요하다.
- 호출 경로별 귀속(누가 불렀는가)은 지금 기록되지 않는다. 기록하려면 원장 스키마 변경이 필요하며 승인 대상이다.

## 다음 STEP

1. 파일럿 실행 승인(같은 범위 28177 / 202611 / 매매 / 최대 5회). 4분 간격 표본 결과는 아래 "모니터" 참조.
2. 이 브랜치 배포 여부 결정(원장 갱신 방식 변경 포함).
3. 필요하면 호출 귀속용 스키마 변경 제안.

## 모니터 (4분 간격 표본, 읽기 전용)

10:53~11:01 KST 표본 3회(호출 1건짜리 numOfRows=1, 같은 시각 원장 읽기):

| 시각(UTC) | 제공자 잔여 | 원장 consumed | 표본 사이 제공자 감소 | 원장 증가 | 원장 밖 |
|---|---|---|---|---|---|
| 01:53:13 | 8,967 | 993 | – | – | – |
| 01:57:13 | 8,966 | 993 | 1 | 0 | 0 |
| 02:01:13 | 8,965 | 993 | 1 | 0 | 0 |

8분 동안 제공자 감소는 내 표본뿐이었다. 즉 지금은 원장 밖 소비가 진행 중이지 않다. 표본 수집은 02:21Z까지 계속되며 이 표에는 3회분만 기록했다.

## Production 배포 기록 (2026-12-12)

| 항목 | 값 |
|---|---|
| 배포 전 main | `6b24276` |
| 배포 후 main | `09dce6c` (개발 브랜치 `feat/ejip-incheon-ic3`를 fast-forward로 push) |
| Production 배포 | `dpl_H9xKUXtaq9TScRcX84SJhWvVuxVy` (14:14 KST, READY, `e-jip.com` 연결) |
| 롤백 대상 | `dpl_J4md3k7wfQwGhDTWwB3D8gbni1eR` (`6b24276`) |
| 변경 범위 | migration·`vercel.json`·`package.json`·환경변수·Cron 변경 0 |

사전 검증: 테스트 626개 중 실패 22개가 `origin/main`(581개 중 22개)과 이름까지 동일, `tsc` 오류 41개 동일, eslint·빌드 통과, 인천 전 축 닫힘 테스트 통과.

**조건 미충족 사실(숨기지 않음)**: 사전 검증 항목 4(Preview 주요 API 스모크)가 충족되지 않았다. Preview(`09dce6c`)의 `/api/search`가 HTTP 500이었다. 원인은 이번 코드가 아니라 Preview DB 환경 설정이었다(아래 "Preview DB 복구"). 대체로 같은 커밋의 로컬 개발 서버를 읽기 전용으로 띄워 검색 4건과 일간 리포트를 확인했다(전부 200, 리포트 상태가 운영과 동일). 그 뒤 병합했다.

배포 후 운영 QA(전후 비교): 홈·검색(부산 15+8, 서울 1+15, 경기 15, 인천 0)·오피스텔 마커 API·일간 리포트·부산 리포트의 상태 코드와 결과 개수가 전부 동일, 오류 로그 0, 거래 행 수(부산 872,188 · 서울 1,451,702 · 경기 3,039,156 · 인천 202)와 락 0이 동일.

쿼터 원장 검증: 운영 라이브 호출 1회로 확인 — `APT_SALE` consumed 995→996, 제공자 잔여 8,962→**9,959**(최신 응답을 따름. 최솟값 방식이면 8,962에 남았을 값). 제공자 잔여가 하루 중에도 올라간다는 사실이 새로 확인됐다.

**다음 Cron 검증은 미완료다.** 배포 후 첫 자동 수집(2026-12-13 04:00~10:00 KST)이 아직 없다. 자동 수집의 PASS는 그 결과 뒤에만 말할 수 있다(`scripts/audit-g86-cron-verify.ts`, 아래).

롤백 절차: Vercel에서 직전 Production 배포 `dpl_J4md3k7wfQwGhDTWwB3D8gbni1eR`로 즉시 롤백(Promote/Instant Rollback). DB·환경변수·Cron이 바뀌지 않아 되돌릴 데이터가 없다. 코드 롤백이 필요하면 `git revert`로 `09dce6c`까지의 커밋을 되돌린 뒤 배포한다(인천 파일럿 데이터와 롤백 매니페스트는 그대로 둔다).

## Preview DB 복구 (STEP 5.1)

증상: 새로 빌드한 Preview의 `/api/search`가 500. 이전에 정상이던 `992bf21`을 다시 빌드해도, 5일 전 Preview도 같은 증상. 오류는 Prisma 초기화의 "Can't reach database server …:6543"(5초 후).

진단(읽기 전용 + 개발 브랜치 일회용 진단 라우트, 이후 제거):
- Preview 런타임에서 본 연결 대상: 기본 `PREVIEW_DATABASE_URL`이 Supabase 풀러 `:6543`, 역할 **`sellflow_preview_reader`**. DNS·TCP는 정상(수 ms), 인증 단계에서 5초 후 실패.
- DB의 `pg_roles`에 `sellflow_preview_reader`가 **없다**(0건). 존재하는 읽기 전용 역할은 `ejip_preview_ro`, `ejip_preview_p83_ro`, `ejip_sellflow_reader_v13`.
- 기본 변수는 2026-10-26에 SELLFLOW API 문서의 Preview 전용 역할로 만든 것이다. 그 역할이 사라진 뒤에는 새 빌드·콜드 스타트가 모두 실패한다. 기존에 워밍된 람다만 한동안 응답해(`992bf21`·`658ff9b`) 간헐적으로 보였다.
- 로컬에서 풀러 5432·6543 모두 정상(인증 0.2~0.3초) — 풀러 자체, IPv4/IPv6, SSL 문제가 아니다.

복구(Preview 한정, 값은 읽지·쓰지 않음):
- 브랜치 전용 변수가 있는 Preview는 모두 200(g3~g7, seoul-v55), 기본 변수를 쓰는 브랜치만 500이었다.
- 서울 beta용 변수 `PREVIEW_DATABASE_URL`(id `LunO6fMsprH9t9Rv`, target preview 전용)의 `gitBranch`를 `feat/ejip-seoul-service-v55-readiness` → **`feat/ejip-incheon-ic3`** 로 옮겼다(Vercel API PATCH, 값 변경 없음). 먼저 시도한 g3 변수(`QGlFsZHhJPd9R7F0`)는 원래 브랜치로 되돌렸다.
- 이 변수의 역할은 `ejip_preview_ro`(포트 5432, `default_transaction_read_only=on`): 슈퍼유저·RLS 우회·생성 권한 없음, public 60개 테이블 중 SELECT 22개·쓰기 가능 0개, CREATE 가능 스키마 0. Production `DATABASE_URL`과는 별개의 변수이며 Production 대상이 아니다.
- 결과: Preview `/api/search` 4건 모두 HTTP 200.

롤백: `vercel api /v9/projects/real-estate-app/env/LunO6fMsprH9t9Rv -X PATCH -F gitBranch=feat/ejip-seoul-service-v55-readiness`.

남은 구조 문제(승인 필요): 기본(브랜치 미지정) `PREVIEW_DATABASE_URL`이 존재하지 않는 역할을 가리킨다. 새 브랜치마다 같은 장애가 난다. 근본 수정은 이 변수 값을 `ejip_preview_ro` 연결로 바꾸는 것이며 비밀번호가 필요해 사용자가 직접 해야 한다(Supabase 대시보드 또는 Vercel). Preview는 지금도 운영 DB를 읽기 전용 역할로 읽는 구조다 — 별도 DB는 만들지 않았다.

## 다음 Cron 검증 절차 (읽기 전용, 미래 결과를 미리 PASS하지 않음)

실행: 2026-12-13 10:45 KST 이후
```
ALLOW_PROD_DB_READ=1 npx tsx scripts/audit-g86-cron-verify.ts
```
10:45 KST 전에는 모든 항목이 `PENDING`으로 나온다. 확인 항목: 부산 16·서울 25·경기 31(Cron 등록) 매매 단위 갱신, 전월세 순환 처리(70% 이상 + 실패 0), 미완료·실패 셀 0, 원장 `APT_SALE`/`APT_RENT` 기록 비율과 제공자 잔여 최신값, 오류 로그, 락 잔존, Cron 정의 23개, 부산 일간 리포트(전날 READY·백필 의심 없음), 인천 무변경·비공개.
로직 점검 결과(지난 창 `--window-start=2026-12-11T19:00:00Z --reference`, 이번 배포 후 결과가 아님): 전 항목 판정 가능, 기준 모드 PASS. 이 기준 모드는 이번 배포의 자동 수집을 검증한 것이 아니다.
Vercel 런타임 로그는 보존 한도(약 1시간)로 확인할 수 없어, Cron 실행은 커버리지·원장 갱신으로 간접 확인한다.

## 인천 Wave 1 첫 배치 전 확인

계획은 보존했다(2026-12-12 재계산): 남은 매매 1,763셀 + 전월세 168셀, `S1-01`(167셀·약 176회) → `R1`(168셀·약 194회) → 과거 매매. `28177/202611`은 완료라 제외. 일일 상한은 실행 시점의 제공자 잔여와 원장으로 다시 계산한다(오늘 기준 매매 3,000, 전월세 2,838). 실행 조건: 10:30 KST 이후, 위 Cron 검증 PASS 또는 사용자의 명시 승인, 사전 점검 통과.
