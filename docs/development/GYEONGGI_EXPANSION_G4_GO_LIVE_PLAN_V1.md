# GYEONGGI_EXPANSION_G4_GO_LIVE_PLAN_V1

## 1. 목적 및 범위

- **목표**: 경기도 Wave 1 신규 9개 지역(`41135, 41465, 41463, 41450, 41290, 41171, 41173, 41285, 41287`)의 E-JIP 운영 개방(Go-Live)을 위한 코드 통합, 공개 스위치, Cron 동기화, 배포 및 롤백 계획을 확정한다.
- **작업 브랜치**: `feat/ejip-gyeonggi-expansion-g4`
- **보존된 기존 Production 배포**: `https://real-estate-4w7l8r7pk-park11.vercel.app`

---

## 2. G3.4 확정 데이터 기준선

- **Wave 1 신규 9개 지역**:
  - 아파트 마스터: `1,783개` (기존 `1,675` + 전월세 보완 `108`)
  - 정확 좌표(`exact`): `1,653개 (92.71%)` | 좌표 미확인(`null` 안전 격리): `130개 (7.29%)`
  - 매매 실거래: `710,774건` (`200601`~`202612`, 마스터 연결률 `100.00%`)
  - 전월세 실거래: `156,834건` (`202501`~`202612`, 마스터 연결률 `100.00%`)
- **기존 경기 공개 8개 지역**:
  - 마스터 `1,358개` (`1,193` + `165`), 기존 매매 `544,770건` 보존, 전월세 `115,980건` (`100.00%` 연결)

---

## 3. Production 공개 스위치 및 환경변수

- **코드 스위치**: `src/lib/region/enablement.ts` 내 `export const GYEONGGI_WAVE1_PUBLIC_ENABLED = false;`
  - `GYEONGGI_WAVE1_PUBLIC_ENABLED = true`로 변경 후 **`main` 병합 및 Production 재배포 필수** (`ENABLEMENT_BY_LAWDCD`와 `NEXT_PUBLIC_VERCEL_ENV`가 빌드 시점에 평가·인라인되므로 런타임 환경변수 변경만으로는 반영되지 않음).
  - 개방 축: `app`, `search`, `map`, `detail`, `cronSync` (`DB-only`, live MOLIT 차단).
  - 비공개/미지원 유지 축: `report`, `stats`, `supply`, `sitemap`, `seoIndex` (`false`), Score V2 / 학군 (`NOT_COVERED` 정직 표시).
- **Production 환경변수 변경**: 불필요 (`NEXT_PUBLIC_VERCEL_ENV`는 Vercel 시스템 자동 주입, 별도 비밀 추가 없음).

---

## 4. Cron 및 데이터 최신성 계획 (승인 후 활성화)

- **스코프**: 기존 `src/lib/sync/sale-sync-scope.ts` 및 `rent-sync-scope.ts`의 `'gyeonggi-wave1'` (9개구) 재사용.
- **스케줄 충돌 방지**: 부산(04:00 KST) · 서울(04:15 KST) · 경기 8구 이후 시차 실행(예: `04:30 KST` sale-sync, `08:30 KST` sale-recheck, `05:30 KST` rent-sync).
- **체크포인트·쿼터·품질 가드**:
  - 미완료 현재 월(`202612`)은 `PARTIAL` 유지 (`COMPLETE` 오표기 금지).
  - 취소/정정 거래는 `planSaleCellWrites` / `planRentCellWrites` 그룹 가드 그대로 적용.
  - 일일 추가 MOLIT 호출: 9개구 × 최근 창 ≈ `~150~200회/일` (일일 한도 `10,000회`, 안전 예약 `2,000회` 내).
- **자동 갱신 전 안내**: Cron 활성화 전까지는 G2-A 수집 기준일(`2026-12-05`) 데이터를 제공함을 명시.

---

## 5. 롤백 계획 (즉시 원복)

1. **Vercel 즉시 롤백 (무중단 ~10초)**: `vercel rollback https://real-estate-4w7l8r7pk-park11.vercel.app` 실행 → 신규 9개 지역 즉시 비공개 복귀(DB 변경 0건).
2. **코드 기반 롤백 (Git History 보존)**: `src/lib/region/enablement.ts`의 `GYEONGGI_WAVE1_PUBLIC_ENABLED`를 `false`로 되돌린 커밋 push → 재배포.
3. 적재된 DB 데이터(`1,783` 마스터 / `710,774` 매매 / `156,834` 전월세)는 `isPublicRegionAllowed` 게이트에 의해 자동 비노출되므로 DB 삭제가 불필요하다.
