# GYEONGGI_EXPANSION_G3_PREVIEW_AND_ENRICHMENT_V1

## 1. 목적 및 범위

- **목표**: 경기도 Wave 1 신규 9개 지역의 좌표 확보 계획(G3-A), 전월세 미연결 30,296건 마스터 보완 계획(G3-B), 서비스 연결 및 격리 Preview 배포·브라우저 QA(G3-C/D/E)를 완료한다.
- **브랜치**: `feat/ejip-gyeonggi-expansion-g3`
- **운영 DB 쓰기**: **0건** (분석·로직 구현·격리 Preview 검증만 수행)

---

## 2. G3-A: 신규 1,675개 마스터 좌표 확보 분석

- **대상**: Wave 1 9개구 `ApartmentMaster` **1,675개**
- **현재 좌표 보유**: `0개` (`latitude = null, longitude = null, geocodeQuality = null`)
- **주소 메타 보유**: `1,675 / 1,675개 (100%)` 모두 `sggCd`, `umdName`, `jibun` 보유 (`roadAddress = 0`, `jibunAddress = 0`)
- **추가 지오코딩 필요량**: **1,675개 단지** × 2회(Kakao 순방향 주소검색 + 역지오코딩 필지 검증) = **예상 3,350회 Kakao Local API 호출** (무료 일일 한도 내, 별도 승인 후 실행)
- **코드 가드**: `src/lib/sync/gyeonggi-g3-enrichment.ts` (`isSafeRenderableMasterCoord`, `filterRenderableMapMarkers`, `buildG3GeocodingPlan`) — 미확인/null/failed 좌표는 지도 마커에서 제외하며, 시군구 중심 좌표 대체 금지.

---

## 3. G3-B: 전월세 미연결 30,296건 원인 분석 및 보완 계획

| 대상 | 미연결 전월세 행 수 | 공식 `aptSeq` 보유 행 | 공식 `aptSeq` 누락 행 | 부족 마스터(고유 `aptSeq`) | 동일 지번·상이 `aptSeq` |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Wave 1 (9개구)** | 13,090건 | **13,090건 (100%)** | 0건 | **108개 단지** | 3개 단지 |
| **기존 경기 8개구** | 17,206건 | **17,206건 (100%)** | 0건 | **165개 단지** | 0~소수 |
| **합계** | **30,296건** | **30,296건 (100%)** | **0건** | **273개 단지** | - |

- **원인**: 매매 이력이 없는 전월세 전용·임대·신축 단지(예: `41463-1816` 수지구청역롯데캐슬하이브엘, `41450-237` 하남풍산참아름, `41113-2223` 수원권선꿈에그린아파트 등).
- **보완 방식**: `planRentMasterEnrichment` — 이름 유사성 임의 매칭 금지, 공식 `aptSeq` 기반 Create-Only 마스터 **273개** 생성 시 **30,296건 100% 결정론적 연결 가능** (`ApartmentRentHistory.masterId` UPDATE 불필요).

---

## 4. G3-C/D: 격리 Preview 구성

- `src/lib/region/enablement.ts`: `isDbOnlyLawdCd`에 `resolveGyeonggiExpansionDbOnly(GYEONGGI_EXPANSION_LAWDCDS, lawdCd)` 반영 → Preview에서 Wave 1 9개구가 live MOLIT 호출 없이 DB-only로 동작.
- Vercel Preview 브랜치 스코프 환경변수(`feat/ejip-gyeonggi-expansion-g3` 한정):
  - `NEXT_PUBLIC_GYEONGGI_EXPANSION_PREVIEW=true`
  - `NEXT_PUBLIC_GYEONGGI_EXPANSION_LAWDCDS=41135,41465,41463,41450,41290,41171,41173,41285,41287`
- Production 공개 스위치(`GYEONGGI_EXPANSION_LAWDCDS=[]`), `sitemap.ts`, Score V2, 학군 가드 불변.
