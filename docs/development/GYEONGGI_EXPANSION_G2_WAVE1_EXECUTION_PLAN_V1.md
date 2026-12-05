# GYEONGGI_EXPANSION_G2_WAVE1_EXECUTION_PLAN_V1

## 1. 목적 및 범위

- **목표**: 경기도 G1 기반(`feat/ejip-gyeonggi-expansion-g1`, `819853daef1c41d9357ecb69124c7d947e856b0a`)과 기존 서울/전국 백필 엔진을 재사용해 **경기도 Wave 1 신규 9개 지역**의 `ApartmentMaster`, 매매(`ApartmentTradeHistory`), 전월세(`ApartmentRentHistory`) 실데이터 수집·적재 실행 체계를 완성한다.
- **작업 브랜치**: `feat/ejip-gyeonggi-expansion-g2` (Worktree: `D:\anti2\aaa\real-estate-app\.worktrees\gyeonggi-expansion-g1`)
- **현재 상태**: **실행 준비 및 드라이런 완료 (운영 DB 쓰기 0건, 대량 유료 API 호출 0건, 공개 노출 OFF 유지)**

### Wave 1 고정 대상 (9개 지역)
1. `41135` 성남시 분당구
2. `41465` 용인시 수지구
3. `41463` 용인시 기흥구
4. `41450` 하남시
5. `41290` 과천시
6. `41171` 안양시 만안구
7. `41173` 안양시 동안구
8. `41285` 고양시 일산동구
9. `41287` 고양시 일산서구

---

## 2. 단계별 실행 계획 및 비용/쿼터/소요시간 추산 (`asOfYm = 202612`)

| 단계 | 범위 | 기간 | 총 셀 수 | 예상 행 수 | 정상 MOLIT 호출 | 상한 호출(+15%) | Kakao 호출 | 예상 DB 용량 | 예상 시간 |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Stage 1: Master Seed** | Wave 1 9개구 | `202501`~`202612` (24개월) | 216 | ~47,520 discovery | 227 | 262 | 0 | ~23.2 MB | 2.1분 |
| **Stage 2: Sale Backfill** | Wave 1 9개구 | `200601`~`202612` (252개월) | 2,268 | ~476,280 | 2,382 | 2,740 | 0 | ~172.6 MB | 21.7분 |
| **Stage 3: Rent Backfill** | Wave 1 9개구 | `202501`~`202612` (24개월) | 216 | ~118,800 | 270 | 311 | 0 | ~45.3 MB | 2.4분 |
| **Wave 1 합계** | **9개구** | - | **2,700** | **~642,600** | **2,879** | **3,313** | **0** | **~241.1 MB** | **26.2분** |
| **별도 옵션: 기존 경기 8구 전월세 보강** | 기존 8개 공개구 | `202501`~`202612` (24개월) | 192 | ~96,000 | 235 | 271 | 0 | ~36.6 MB | 2.1분 |

- 일일 MOLIT 쿼터 한도 `10,000회`, 안전 예약분 `2,000회`(실사용 가용 `8,000회/일`) 기준 Wave 1 상한 호출 `3,313회`는 **1일 배치 내 실행 가능** (`recommendedDailyChunks = 1`).
- Kakao 좌표 보강 호출: **0회** (G2 Wave 1 적재 범위 외).

---

## 3. 안전장치, 중복 방지, 중단/재개 및 외과적 롤백 계약

1. **기본 Dry-Run & 하드 차단**:
   - `scripts/gyeonggi-g2-dryrun.ts`는 기본 `DRY_RUN`으로 동작하며, `--apply` 플래그는 `ALLOW_PROD_DB_WRITE=1`과 `G2_WAVE1_APPLY_APPROVED=1` 두 환경변수가 모두 설정되지 않으면 `BLOCKED_FOR_APPLY` 오류로 즉시 차단된다.
2. **중복 방지(Idempotency)**:
   - `ApartmentMaster`: `(lawdCd, aptSeq)` 기준 `EXISTING_SKIPPED` create-only 정책.
   - `ApartmentTradeHistory`: `naturalKey` 유니크 인덱스 + `planSaleCellWrites` 취소/신규 판정.
   - `ApartmentRentHistory`: `rentNaturalKeyStr` + 결정론적 `occurrenceIndex` + Option E 그룹 가드(`planRentCellWrites`), `COMPLETE` 셀만 저장(`PARTIAL`/`INVALID` 저장 금지).
3. **체크포인트 기반 중단/재개(Resume)**:
   - `${lawdCd}:${dealYmd}` 키 단위로 완료 셀을 기록하며, 재실행 시 `filterPendingCells`가 `COMPLETE` 셀을 건너뛰고 미완료/오류 셀만 재시도한다.
4. **자동 정지 조건(Circuit Breaker)**:
   - `quotaRemaining <= 2,000` 도달 시 체크포인트 저장 후 정지
   - 연속 API 오류 5회 이상 시 정지
   - Master `REVIEW` 비율 > 5% 또는 스키마 불일치 시 즉시 중단
5. **외과적 롤백(Surgical Rollback)**:
   - 포괄적 `DELETE ... WHERE lawd_cd LIKE '41%'` 절대 금지.
   - 실행 단위 `runId` + `insertedNaturalKeys` 매니페스트(`validateSurgicalRollbackManifest`)를 통해 해당 실행에서 신규 삽입된 행만 정밀 삭제하며, 기존 경기 8개 공개구(`41111`~`41210`), 서울 25구, 부산 16구, SELLFLOW GOLD/P8.3-R 데이터를 100% 보호한다.

---

## 4. 데이터 품질 및 비노출 정직성 가드

- `GYEONGGI_EXPANSION_LAWDCDS`: `[]` 유지 (`DISABLED_BY_DEFAULT`) — 적재 완료 전/승인 전 공개 노출 차단.
- `exact_coord_count = 0`: Wave 1 마스터·실거래 적재 직후 좌표는 `null`/`UNVERIFIED` 상태를 유지하며, 거짓 좌표 또는 추정 좌표를 생성하지 않는다.
- `Score V2` / `학군(attendanceZone)`: `NOT_COVERED` 상태를 정직하게 유지한다.

---

## 5. 로컬 검증 결과

- 단위 테스트 (`npx tsx --test src/lib/sync/gyeonggi-g2-plan.test.ts src/lib/region/gyeonggi-expansion-g1.test.ts src/lib/sync/sale-sync-scope.test.ts src/lib/sync/rent-sync-scope.test.ts`): **39/39 PASS**
- 드라이런 실행 (`npx tsx scripts/gyeonggi-g2-dryrun.ts`): **PASS** (`dbWritesExecuted: 0`, `molitCallsExecuted: 0`, `kakaoCallsExecuted: 0`, `isDisabledByDefault: true`, `rollbackSelfTestOk: true`)
- 타입체크 (`npx tsc --noEmit`): G2 신규 파일 오류 **0건** (기존 `scripts/` 내 프리익지스팅 스크립트 오류만 존재, `FAIL_EXISTING_SCRIPT_ERRORS`)
- Next.js 프로덕션 빌드 (`npm run build`): **PASS** (43/43 정적 페이지 생성 성공)

---

## 6. 운영 DB 쓰기 승인 요청 (Section 9)

현재까지 운영 DB 쓰기, 대량 유료 API 호출, `main` 병합, Production 배포는 **0건**입니다.  
다음 작업을 실제 운영 Supabase(`ztlnagzmwksgjkappfyh`)에 실행하려면 사용자 승인이 필요합니다:

1. **Wave 1 9개구 ApartmentMaster Create-Only 시딩** (216셀, 정상 ~227호출)
2. **Wave 1 9개구 매매 실거래 전체 백필 (`200601`~`202612`)** (2,268셀, 정상 ~2,382호출 / 상한 ~2,740호출)
3. **Wave 1 9개구 전월세 실거래 백필 (`202501`~`202612`)** (216셀, 정상 ~270호출 / 상한 ~311호출)
4. *(선택)* **기존 경기 8개 공개구 전월세 갭 보강 (`202501`~`202612`)** (192셀, 정상 ~235호출 / 상한 ~271호출)

승인 시 Wave 1 9개구 실데이터 적재를 순차 실행하며, 적재 중에도 공개 노출(`GYEONGGI_EXPANSION_LAWDCDS=[]`)은 비활성 상태를 유지합니다.
