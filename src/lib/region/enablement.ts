// REGION_REGISTRY_V1 §13 — "지역이 **존재**한다"와 "지역이 **서비스에 열려 있다**"를 분리한다.
//
// registry.ts는 서울·경기의 계층을 정확히 표현하지만, 그것은 데이터 모델일 뿐 출시가 아니다.
// 실제 공개 여부는 이 파일 하나가 정한다. 그래서 registry에 지역을 추가하는 작업이
// 실수로 페이지를 열거나 sitemap을 늘리는 일이 구조적으로 불가능하다.
//
// 현재 열려 있는 지역: **부산광역시뿐**. 서울·경기는 registry에 존재하지만 모든 기능에서
// 닫혀 있다(데이터가 없고, Score 곡선도 부산 보정이며, 리포트/통계/cron도 부산 고정이다 —
// SEOUL_GYEONGGI_EXPANSION_DATA_AUDIT_V1 §27 참고).
//
// 이 파일은 기존 기능의 동작을 바꾸지 않는다. 각 소비자(리포트 allowlist, sitemap scope,
// cron 기본값 등)는 아직 자기 가드를 그대로 갖고 있고, 이 모듈은 그 정책을 **한 곳에서
// 읽을 수 있게** 해 줄 뿐이다. 소비자 이관은 다음 STEP에서 기능별로 진행한다.

import { getRegionByLawdCd, REGION_NODES, type RegionNode } from './registry';

/**
 * 기능별 공개 상태. 지역 하나가 "열렸다/닫혔다"로 뭉뚱그려지지 않도록 축을 나눈다 —
 * 실제로 확장은 이 축들이 서로 다른 시점에 열린다(데이터 적재 → 앱 노출 → 색인).
 */
export interface RegionEnablement {
  /** 앱에서 해당 지역을 고를 수 있는가(지역 선택기·주변 단지 목록 등 지역 단위 노출). */
  app: boolean;
  /** GYEONGGI_PUBLIC_EXPOSURE_GUARD_V1 — 검색(단지·지역·별칭 fallback) 결과에 싣는가. */
  search: boolean;
  /** 지도 마커·/api/transactions 응답을 내주는가. */
  map: boolean;
  /** 단지 상세(실거래·정보·점수·교육)와 단지 비교를 내주는가. */
  detail: boolean;
  /** 한장 리포트가 이 지역을 지원하는가. */
  report: boolean;
  /** 통계 화면이 이 지역을 지원하는가. */
  stats: boolean;
  /**
   * GYEONGGI_8_PREVIEW_FINAL_BLOCKER_V1 — 공급(청약홈 분양 원천, `/api/stats/supply`)의 시도·시군구 단위 조회를 내주는가.
   * `stats`와 분리한 이유: 공급은 실거래·master와 무관한 공공 원천이라 서울 beta 8구는 stats가 닫힌 채로 공급을
   * 내주고 있었다(SEOUL_BETA_EXPOSURE_LEAK_CLOSE_V1). 그 정책을 여기로 옮겨 명시하고, 경기 beta는 닫는다.
   */
  supply: boolean;
  /** sitemap에 URL을 넣는가. */
  sitemap: boolean;
  /** 검색엔진 색인을 허용하는가. */
  seoIndex: boolean;
  /** 정기 sync(cron)가 이 지역을 수집하는가. */
  cronSync: boolean;
}

const NOT_ENABLED: RegionEnablement = {
  app: false, search: false, map: false, detail: false, report: false, stats: false, supply: false, sitemap: false, seoIndex: false, cronSync: false,
};

const BUSAN_ENABLED: RegionEnablement = {
  app: true, search: true, map: true, detail: true, report: true, stats: true, supply: true, sitemap: true, seoIndex: true, cronSync: true,
};

/**
 * 시도 단위 공개 상태. **여기에 없는 시도는 전부 닫힘**이다(기본값이 닫힘이라,
 * registry에 지역을 추가하는 것만으로는 아무것도 열리지 않는다).
 */
const ENABLEMENT_BY_SIDO: Readonly<Record<string, RegionEnablement>> = {
  '26': BUSAN_ENABLED, // 부산광역시 — 현재 유일한 출시 지역
  // '11': 서울특별시 — registry에는 존재하지만 미출시(아래 시군구 allowlist 참고)
  // '41': 경기도     — registry에는 존재하지만 미출시
};

// ── SEOUL_MOBILE_BETA_PREP_V1 — 시군구 단위 allowlist ────────────────────────────
//
// 서울은 **시도 전체로 열 수 없다**. registry에 서울 25구가 전부 있으므로
// `ENABLEMENT_BY_SIDO`에 `'11'`을 넣는 순간 전체 이력도 검증도 없는 17개 구가
// 함께 열린다. 그래서 시도 map은 그대로 두고, 그보다 **먼저** 보는 시군구 층을 둔다.
//
// 이 층은 시도 map을 덮어쓰지 않고 앞에서 가로챈다(부산 16구는 계속 시도 층이 답한다).
// 결과적으로 `getSidoEnablement('11')`은 **계속 전부 false**다 — 이것이 중요하다:
//   · "서울 전체"(sidoCode=11) 통계/피드 요청은 지금처럼 거부된다.
//   · `?sido=서울특별시` 이름 경로도 거부된다.
//   · 시도 단위 DB-first(`isTradeDbFirstSido`)도 거부된다 — 8/25구만 적재돼 있어
//     "시도 전체 DB-first"는 부분이 아니라 **틀린** 답이기 때문이다.
// 즉 열리는 것은 오직 아래 목록의 시군구를 **직접** 지정한 요청뿐이다.

/** 서울 모바일 beta 대상 8개 구. 전체 이력 적재 + 사후 검증(원천=DB)을 통과한 구만 있다. */
export const SEOUL_BETA_LAWDCDS = [
  '11110', // 종로구
  '11140', // 중구
  '11170', // 용산구
  '11215', // 광진구
  '11230', // 동대문구
  '11410', // 서대문구
  '11440', // 마포구
  '11545', // 금천구
] as const;

/**
 * beta 공개 마스터 스위치. **이 값 하나가 서울 노출 전체를 좌우한다.**
 * false인 동안 `ENABLEMENT_BY_LAWDCD`는 빈 객체이고, 서울은 모든 축에서 닫혀 있다
 * (즉 이 파일을 제외한 어떤 동작도 지금은 바뀌지 않는다).
 */
export const SEOUL_BETA_ENABLED = true;

/**
 * beta에서 실제로 여는 축.
 *
 * `app`·`cronSync`만 연다 — 서울에 있는 데이터가 **매매 실거래 + 단지 master(좌표)뿐**이기 때문이다.
 *   · `cronSync`: 매매를 DB에 유지하고 있으므로 상세/지도의 DB-first 읽기가 옳다.
 *   · `stats`  : 전월세·학교·입지/시장 피처가 전부 부산 전용이고, feed의 DB 경로도 시도 고정이다.
 *   · `report` : 리포트/SEO 범위는 `BUSAN_DISTRICTS` 기반이라 지역 일반화가 선행돼야 한다.
 *   · `sitemap`·`seoIndex`: 위 리포트 범위가 정리되기 전에는 색인 대상이 될 수 없다.
 * 데이터가 준비되는 순서대로 축을 하나씩 여는 것이 이 인터페이스의 목적이다.
 */
const SEOUL_BETA_ENABLEMENT: RegionEnablement = {
  app: true,
  search: true,
  map: true,
  detail: true,
  report: true,
  stats: false,
  // 공급(청약홈)은 기존 정책대로 8구 단위 조회를 내준다(SEOUL_BETA_EXPOSURE_LEAK_CLOSE_V1 — "서울 전체"는 시도 층이 닫혀 계속 막힘).
  supply: true,
  sitemap: false,
  seoIndex: false,
  cronSync: true,
};

/**
 * 시군구 단위 공개 상태. 스위치가 꺼져 있으면 **빈 객체**이므로 어떤 조회도 시도 층으로 떨어진다.
 * 여기에 없는 시군구는 이 층이 관여하지 않는다(부산은 계속 시도 층이 답한다).
 */
// ── GYEONGGI_CRON_AND_PUBLIC_READINESS_AUDIT_V1 — 경기 beta **후보**(스위치 OFF) ─────────────────────
//
// 서울 beta 준비(SEOUL_MOBILE_BETA_PREP_V1)와 같은 방식: 대상 구와 축을 코드로 고정해 두고 스위치는 끈다.
// 스위치가 false인 동안 아래 목록은 ENABLEMENT_BY_LAWDCD에 들어가지 않으므로 **런타임 동작 변화 0**이다.
// 켜는 것은 별도 승인(GYEONGGI_PUBLIC_BETA_APPROVAL)이며, 그때도:
//   · 시도 층(ENABLEMENT_BY_SIDO)에 '41'을 넣지 않는다 — 넣으면 48개 노드(41135 포함)가 전부 열린다
//   · "경기도 전체"는 isSidoPartiallyPublic('41') = true로 계속 막힌다
//   · report·stats·sitemap·seoIndex는 닫힌 채다
//   · cronSync(DB-first 읽기 스위치)는 경기 cron이 돌고 검증된 뒤 별도 결정 — 그 전에는 live MOLIT 읽기다

/** 경기 beta 후보 8구 — 매매 전체 이력 적재·parity + master 1,193 적재·parity를 통과한 구만. 41135(분당) 제외. */
export const GYEONGGI_BETA_LAWDCDS = [
  '41111', // 수원시 장안구
  '41113', // 수원시 권선구
  '41115', // 수원시 팔달구
  '41117', // 수원시 영통구
  '41131', // 성남시 수정구
  '41133', // 성남시 중원구
  '41150', // 의정부시
  '41210', // 광명시
] as const;

/** 경기 beta 스위치. **false = 경기 전 축 닫힘(현재).** */
export const GYEONGGI_BETA_ENABLED = true;

/** 경기 beta에서 여는 축. 앱·검색·지도·상세 + DB-first 읽기(cronSync) — 리포트/통계/공급/색인/사이트맵은 닫힘. */
export const GYEONGGI_BETA_ENABLEMENT: RegionEnablement = {
  app: true,
  search: true,
  map: true,
  detail: true,
  report: false,
  stats: false,
  supply: false,
  sitemap: false,
  seoIndex: false,
  // GYEONGGI8_FINAL_PREVIEW_PREP_V1 — 서울25와 같은 방식: 열리면 적재된 DB를 읽고(DB-first), live MOLIT는
  // api-molit 단일 관문(isDbOnlyLawdCd)에서 닫힌다(전월세 등 미적재 유형은 "준비 중"). 이 프로필은 경기 8구가
  // 열린 빌드(Preview 전용 스위치 또는 Production 스위치)에서만 쓰이므로 스위치가 꺼진 Production 동작 변화 0.
  // Production 공개 전 조건: 경기 매매 cron 자연 실행 검증(GYEONGGI_CRON_RUNTIME) — 별도 승인 단계.
  cronSync: true,
};

// ── GYEONGGI8_FINAL_PREVIEW_PREP_V1 — 경기 8구 **Preview 전용** 스위치(기본 닫힘) ─────────────────────
//
// (예전 GYEONGGI_8_PUBLIC_BETA_PREVIEW_V1 b52c6c8를 현재 main 구조로 다시 만든 것.) Production 스위치
// (GYEONGGI_BETA_ENABLED)는 false 그대로 두고, Preview 빌드에서만 위 8구·위 축을 연다. 두 조건이 **모두** 참일 때만:
//   · NEXT_PUBLIC_VERCEL_ENV === 'preview'                (Vercel이 빌드 시 넣는 시스템 값 — Production 빌드는 'production')
//   · NEXT_PUBLIC_GYEONGGI_8_BETA_PREVIEW === 'true'      (Preview 환경에만 넣는 명시 플래그)
// 둘 다 빌드 시 리터럴로 인라인된다(클라이언트 선택기와 서버 라우트가 같은 값을 본다). 값이 없거나 다르면 닫힘 —
// Production 환경에 플래그를 잘못 넣어도 VERCEL_ENV가 'production'이라 열리지 않는다. 로컬·테스트도 닫힘.
// 여는 범위는 Production 스위치를 켤 때와 **완전히 같다**(같은 목록·같은 축): 41135·나머지 경기·"경기도 전체"는 닫힘.

/** Preview 전용 스위치 판정(순수). 두 값이 정확히 'preview'·'true'일 때만 true — 그 밖(없음·공백·대소문자 차이)은 전부 false. */
export function resolveGyeonggi8PreviewFlag(vercelEnv: string | undefined, previewFlag: string | undefined): boolean {
  return vercelEnv === 'preview' && previewFlag === 'true';
}

/** 이 빌드에서 경기 8구 Preview 공개가 켜졌는가. Production·로컬·테스트 기본값은 false. */
export const GYEONGGI_8_BETA_PREVIEW_ENABLED = resolveGyeonggi8PreviewFlag(
  process.env.NEXT_PUBLIC_VERCEL_ENV,
  process.env.NEXT_PUBLIC_GYEONGGI_8_BETA_PREVIEW
);

/** 경기 8구가 열리는가(순수): Production 스위치 또는 Preview 전용 스위치 — 어느 쪽이든 여는 목록·축은 같다. */
export function resolveGyeonggi8Open(productionEnabled: boolean, previewEnabled: boolean): boolean {
  return productionEnabled || previewEnabled;
}

/** 이 빌드에서 경기 8구가 열렸는가. 현재 Production = false(스위치 꺼짐 · Preview env 없음). */
export const GYEONGGI_8_OPEN = resolveGyeonggi8Open(GYEONGGI_BETA_ENABLED, GYEONGGI_8_BETA_PREVIEW_ENABLED);

// ── GYEONGGI_EXPANSION_G1 — 경기 나머지 34개 시군구 설정 기반 opt-in (기본 닫힘) ────────────────────────
//
// 기존 경기 8구(GYEONGGI_BETA_LAWDCDS)는 유지하고, 나머지 경기 34개 MOLIT leaf 시군구는 기본 OFF다.
// G2 데이터 적재·검증이 끝난 지역만 Preview 환경변수(`NEXT_PUBLIC_GYEONGGI_EXPANSION_PREVIEW=true` 및
// `NEXT_PUBLIC_GYEONGGI_EXPANSION_LAWDCDS=41135,...`)로 선택적으로 열 수 있다. Production 빌드에서는 항상 닫힘.

/** Wave 1 9개 지역 Production 공개 스위치. G4-LIVE 사용자 최종 승인으로 true 활성화. */
export const GYEONGGI_WAVE1_PUBLIC_ENABLED = true;

export const GYEONGGI_WAVE1_LAWDCDS = [
  '41135', // 성남시 분당구
  '41171', // 안양시 만안구
  '41173', // 안양시 동안구
  '41285', // 고양시 일산동구
  '41287', // 고양시 일산서구
  '41290', // 과천시
  '41450', // 하남시
  '41463', // 용인시 기흥구
  '41465', // 용인시 수지구
] as const;

/** Wave 2 14개 수집 단위(기존 활성 7 + 부천 3 + 화성 4) Production 공개 스위치. G5-LIVE 사용자 최종 승인으로 true 활성화. */
export const GYEONGGI_WAVE2_PUBLIC_ENABLED = true;

export const GYEONGGI_WAVE2_LAWDCDS = [
  '41281', // 고양시 덕양구
  '41360', // 남양주시
  '41390', // 시흥시
  '41410', // 군포시
  '41430', // 의왕시
  '41461', // 용인시 처인구
  '41570', // 김포시
  '41192', // 부천시 원미구
  '41194', // 부천시 소사구
  '41196', // 부천시 오정구
  '41591', // 화성시 만세구
  '41593', // 화성시 효행구
  '41595', // 화성시 병점구
  '41597', // 화성시 동탄구
] as const;

/** Wave 3 8개 수집 단위 Production 공개 스위치(G6-LIVE 사용자 최종 승인 후 main 병합·배포). */
export const GYEONGGI_WAVE3_PUBLIC_ENABLED = true;

export const GYEONGGI_WAVE3_LAWDCDS = [
  '41220', // 평택시
  '41271', // 안산시 상록구
  '41273', // 안산시 단원구
  '41310', // 구리시
  '41370', // 오산시
  '41480', // 파주시
  '41610', // 광주시
  '41630', // 양주시
] as const;

/** Wave 4 마지막 8개 수집 단위 Production 공개 스위치(G7-LIVE 사용자 최종 승인 후 main 병합·배포). */
export const GYEONGGI_WAVE4_PUBLIC_ENABLED = true;

export const GYEONGGI_WAVE4_LAWDCDS = [
  '41250', // 동두천시
  '41500', // 이천시
  '41550', // 안성시
  '41650', // 포천시
  '41670', // 여주시
  '41800', // 연천군
  '41820', // 가평군
  '41830', // 양평군
] as const;

/** 설정 기반 경기 확장 allowlist 해석(순수). Preview 환경 + 명시 플래그 + 유효한 경기 MOLIT leaf, 또는 Production 단일 스위치 통과. */
export function resolveGyeonggiExpansionLawdCds(
  vercelEnv: string | undefined,
  previewFlag: string | undefined,
  rawLawdCds: string | undefined,
  productionWave1Enabled = false,
  productionWave2Enabled = false,
  productionWave3Enabled = false,
  productionWave4Enabled = false
): readonly string[] {
  if (
    vercelEnv === 'production' &&
    (productionWave1Enabled || productionWave2Enabled || productionWave3Enabled || productionWave4Enabled)
  ) {
    return [
      ...(productionWave1Enabled ? GYEONGGI_WAVE1_LAWDCDS : []),
      ...(productionWave2Enabled ? GYEONGGI_WAVE2_LAWDCDS : []),
      ...(productionWave3Enabled ? GYEONGGI_WAVE3_LAWDCDS : []),
      ...(productionWave4Enabled ? GYEONGGI_WAVE4_LAWDCDS : []),
    ];
  }
  if (vercelEnv !== 'preview' || previewFlag !== 'true' || !rawLawdCds) return [];
  const gyeonggi8Set = new Set<string>(GYEONGGI_BETA_LAWDCDS);
  const validLeafSet = new Set<string>(
    REGION_NODES.filter((n) => n.sidoCode === '41' && n.isMolitLeaf && !gyeonggi8Set.has(n.lawdCd)).map((n) => n.lawdCd)
  );
  const out = new Set<string>();
  for (const part of rawLawdCds.split(',')) {
    const code = part.trim();
    if (validLeafSet.has(code)) out.add(code);
  }
  return [...out].sort();
}

/** 현재 빌드에서 추가로 열린 경기 확장 시군구 목록. Production(스위치 OFF)·로컬·테스트 기본값은 항상 빈 배열. */
export const GYEONGGI_EXPANSION_LAWDCDS: readonly string[] = resolveGyeonggiExpansionLawdCds(
  process.env.NEXT_PUBLIC_VERCEL_ENV,
  process.env.NEXT_PUBLIC_GYEONGGI_EXPANSION_PREVIEW,
  process.env.NEXT_PUBLIC_GYEONGGI_EXPANSION_LAWDCDS,
  GYEONGGI_WAVE1_PUBLIC_ENABLED,
  GYEONGGI_WAVE2_PUBLIC_ENABLED,
  GYEONGGI_WAVE3_PUBLIC_ENABLED,
  GYEONGGI_WAVE4_PUBLIC_ENABLED
);

// ── SEOUL_25_PUBLIC_BETA_PREP_V1 — 서울 나머지 17구(**Preview 전용, 기본 닫힘**) ─────────────────────
//
// 서울 25구 전체 beta를 위한 준비. 17구의 Production 전체 이력 적재는 2026-09-29 완료·검증됐지만(1,180,587건, drift 0),
// Production 공개는 별도 승인 단계(스위치·cronSync·cron 확장)이므로 이 파일에서 Production은 이 목록을 **절대 열지 않는다**. 열리는 경로는 Preview 빌드 하나뿐이고, 두 조건이 **모두** 참일 때만이다:
//   · NEXT_PUBLIC_VERCEL_ENV === 'preview'           (Vercel이 빌드 시 넣는 시스템 값 — Production 빌드는 'production')
//   · NEXT_PUBLIC_SEOUL_25_BETA_PREVIEW === 'true'   (Preview 환경에만 넣는 명시 플래그)
// 둘 다 빌드 시 **리터럴로 인라인**된다(클라이언트 선택기와 서버 라우트가 같은 값을 본다). 값이 없거나 다르면 닫힘.
// Production 환경에 플래그를 잘못 넣어도 VERCEL_ENV가 'production'이라 열리지 않는다.
//
// 축은 앱·검색·지도·상세만. report·stats·supply·sitemap·seoIndex는 닫힘.
// SEOUL25_PREVIEW_READ_ONLY_DB_V1 — Preview에서는 cronSync(= 상세·지도 DB-first **읽기** 스위치)를 켜서 적재된
// 전체 이력(200507–202609, 1,180,587건)을 read-only 연결(db-url-policy.ts)로 읽는다. 쓰기·cron은 없다(정기 수집
// 범위는 sale-sync-scope.ts가 따로 정한다 — 여기서 바뀌지 않음). 그리고 Preview의 17구는 **live MOLIT를 부르지 않는다**
// (`isDbOnlyLawdCd` — api-molit 단일 관문에서 닫힘). Production 공개는 아래 SEOUL_17_PUBLIC_ENABLED 한 줄이 정한다.

/** 서울 나머지 17구 — Production 적재·사후 검증 후 공개 예정. 현재 Production 공개 0. */
export const SEOUL_17_BETA_LAWDCDS = [
  '11200', // 성동구
  '11260', // 중랑구
  '11290', // 성북구
  '11305', // 강북구
  '11320', // 도봉구
  '11350', // 노원구
  '11380', // 은평구
  '11470', // 양천구
  '11500', // 강서구
  '11530', // 구로구
  '11560', // 영등포구
  '11590', // 동작구
  '11620', // 관악구
  '11650', // 서초구
  '11680', // 강남구
  '11710', // 송파구
  '11740', // 강동구
] as const;

/** Preview 전용 스위치 판정(순수). 두 값이 정확히 'preview'·'true'일 때만 true — 그 밖(없음·공백·대소문자 차이)은 전부 false. */
export function resolveSeoul25PreviewFlag(vercelEnv: string | undefined, previewFlag: string | undefined): boolean {
  return vercelEnv === 'preview' && previewFlag === 'true';
}

/** 이 빌드에서 서울 17구 Preview 공개가 켜졌는가. Production·로컬·테스트 기본값은 false. */
export const SEOUL_25_BETA_PREVIEW_ENABLED = resolveSeoul25PreviewFlag(
  process.env.NEXT_PUBLIC_VERCEL_ENV,
  process.env.NEXT_PUBLIC_SEOUL_25_BETA_PREVIEW
);

// ── SEOUL25_GO_LIVE_PREP_V1 — Production 공개 스위치(단일 지점) ───────────────────────────────────────
//
// GO-LIVE: 아래 SEOUL_17_PUBLIC_ENABLED를 true로 바꾸는 **한 줄**이 17구 Production 공개의 전부다.
//   · 여는 축은 Preview에서 검증한 SEOUL_17_ENABLEMENT 그대로(앱·검색·지도·상세 + DB 읽기). report·stats·supply·
//     sitemap·seoIndex는 닫힌 채다 — 그 축들은 별도 제품 결정 없이 이 스위치로 열리지 않는다.
//   · 켜지면 17구는 DB 전용이다: live MOLIT는 api-molit 단일 관문(isDbOnlyLawdCd)에서 네트워크 없이 실패로 닫힌다.
//   · 정기 수집(cron, sale-sync-scope.ts seoul-b/seoul-c)과 적재 데이터는 이 스위치와 무관하다.
// ROLLBACK: 같은 줄을 false로 되돌려 배포 → 17구는 전 축 닫힘(데이터·cron·서울 8구·부산·경기 불변, DB 롤백 없음).
// 문서: docs/development/SEOUL_25_GO_LIVE_CHECKLIST_V1.md

/** 서울 17구 Production 공개 스위치. **false = 17구 Production 닫힘(현재).** 사용자 최종 승인 뒤에만 true. */
export const SEOUL_17_PUBLIC_ENABLED = true;

/** 17구가 이 빌드에서 열리는가(순수): Production 스위치 또는 Preview 전용 스위치. */
export function resolveSeoul17Open(publicEnabled: boolean, previewEnabled: boolean): boolean {
  return publicEnabled || previewEnabled;
}

/** 이 빌드에서 17구가 열렸는가. 현재 Production = false(스위치 꺼짐 · Preview env 없음). */
export const SEOUL_17_OPEN = resolveSeoul17Open(SEOUL_17_PUBLIC_ENABLED, SEOUL_25_BETA_PREVIEW_ENABLED);

/** 17구에서 여는 축(Preview와 Production 공개가 같은 프로필). 앱·검색·지도·상세 + DB-first 읽기(cronSync). supply는 닫힘. */
export const SEOUL_17_ENABLEMENT: RegionEnablement = {
  app: true,
  search: true,
  map: true,
  detail: true,
  report: true,
  stats: false,
  // SEOUL V5 — 공급(청약홈) 및 한장 리포트 25개 구 확대.
  supply: true,
  sitemap: false,
  seoIndex: false,
  // SEOUL25_PREVIEW_READ_ONLY_DB_V1 — Preview 전용 DB-first 읽기(적재 완료 데이터). 이 프로필은 Preview 빌드에서만 쓰인다.
  cronSync: true,
};

/** DB 전용 판정(순수): 17구가 열렸고(Production 공개 또는 Preview) 서울 17구면 live MOLIT 없이 DB만 읽는다. */
export function resolveDbOnly(seoul17Open: boolean, lawdCd: string | null | undefined): boolean {
  return seoul17Open && !!lawdCd && (SEOUL_17_BETA_LAWDCDS as readonly string[]).includes(lawdCd);
}

/** DB 전용 판정(순수) — 서울 초기 8구: 서울 beta가 열렸고 서울 8구면 live MOLIT 과다 호출 없이 DB만 읽는다(전월세 준비 중 보호). */
export function resolveSeoul8DbOnly(seoulBetaEnabled: boolean, lawdCd: string | null | undefined): boolean {
  return seoulBetaEnabled && !!lawdCd && (SEOUL_BETA_LAWDCDS as readonly string[]).includes(lawdCd);
}

/** DB 전용 판정(순수) — 경기 8구: 경기 8구가 열렸고(Production 또는 Preview) 그 8구면 live MOLIT 없이 DB만 읽는다. */
export function resolveGyeonggiDbOnly(gyeonggi8Open: boolean, lawdCd: string | null | undefined): boolean {
  return gyeonggi8Open && !!lawdCd && (GYEONGGI_BETA_LAWDCDS as readonly string[]).includes(lawdCd);
}

/** DB 전용 판정(순수) — 경기 확장 구: 설정 기반 allowlist에 들어온 유효 경기 leaf면 live MOLIT 없이 DB만 읽는다. */
export function resolveGyeonggiExpansionDbOnly(expansionLawdCds: readonly string[], lawdCd: string | null | undefined): boolean {
  return !!lawdCd && expansionLawdCds.includes(lawdCd);
}

/**
 * 이 빌드에서 이 구가 "DB만 읽고 live MOLIT는 부르지 않는" 구인가: 서울 25구(열렸을 때) · 경기 8구(열렸을 때).
 * 닫힌 구와 부산은 false(부산은 검증된 DB-first + 잔여 실시간 유지).
 */
export function isDbOnlyLawdCd(lawdCd: string | null | undefined): boolean {
  return (
    resolveDbOnly(SEOUL_17_OPEN, lawdCd) ||
    resolveSeoul8DbOnly(SEOUL_BETA_ENABLED, lawdCd) ||
    resolveGyeonggiDbOnly(GYEONGGI_8_OPEN, lawdCd) ||
    resolveGyeonggiExpansionDbOnly(GYEONGGI_EXPANSION_LAWDCDS, lawdCd)
  );
}

/** 경기 G1+ 확장 allowlist 전용 DB-only 판정. */
export function isGyeonggiExpansionDbOnlyLawdCd(lawdCd: string | null | undefined): boolean {
  return resolveGyeonggiExpansionDbOnly(GYEONGGI_EXPANSION_LAWDCDS, lawdCd);
}

/**
 * 시군구 단위 enablement 맵을 만든다(순수). 런타임은 실제 스위치 값으로 한 번 만들고,
 * 테스트·시뮬레이션은 스위치를 바꿔 "켜면 어떻게 되는가"를 본다(Production 설정은 바꾸지 않는다).
 * `seoul17Open`은 서울 beta가 켜져 있을 때만 의미가 있다(서울 beta가 꺼지면 25구 전부 닫힘).
 */
export function buildLawdCdEnablementMap(flags: {
  seoulBeta: boolean;
  gyeonggiBeta: boolean;
  seoul17Open?: boolean;
  gyeonggiExpansionLawdCds?: readonly string[];
}): Readonly<Record<string, RegionEnablement>> {
  const expansion = flags.gyeonggiExpansionLawdCds ?? [];
  return Object.fromEntries([
    ...(flags.seoulBeta ? SEOUL_BETA_LAWDCDS.map((code) => [code, SEOUL_BETA_ENABLEMENT] as const) : []),
    ...(flags.seoulBeta && flags.seoul17Open === true ? SEOUL_17_BETA_LAWDCDS.map((code) => [code, SEOUL_17_ENABLEMENT] as const) : []),
    ...(flags.gyeonggiBeta ? GYEONGGI_BETA_LAWDCDS.map((code) => [code, GYEONGGI_BETA_ENABLEMENT] as const) : []),
    ...expansion.map((code) => [code, GYEONGGI_BETA_ENABLEMENT] as const),
  ]);
}

const ENABLEMENT_BY_LAWDCD: Readonly<Record<string, RegionEnablement>> = buildLawdCdEnablementMap({
  seoulBeta: SEOUL_BETA_ENABLED,
  // GYEONGGI8_FINAL_PREVIEW_PREP_V1 — Production 스위치 **또는** Preview 전용 스위치(Production 빌드에서는 항상 false).
  gyeonggiBeta: GYEONGGI_8_OPEN,
  seoul17Open: SEOUL_17_OPEN,
  gyeonggiExpansionLawdCds: GYEONGGI_EXPANSION_LAWDCDS,
});

/**
 * 시뮬레이션용: 주어진 스위치 조합에서 이 시군구의 enablement(런타임 판정과 같은 규칙 — 시군구 층 먼저, 없으면 시도 층).
 * Production 판정은 항상 getRegionEnablement()를 쓴다.
 */
export function simulateRegionEnablement(
  lawdCd: string | null | undefined,
  flags: { seoulBeta: boolean; gyeonggiBeta: boolean; seoul17Open?: boolean; gyeonggiExpansionLawdCds?: readonly string[] }
): RegionEnablement {
  const node = getRegionByLawdCd(lawdCd);
  if (!node) return NOT_ENABLED;
  return buildLawdCdEnablementMap(flags)[node.lawdCd] ?? getSidoEnablement(node.sidoCode);
}

/** 이 시군구가 시도와 별개로 직접 열려 있는가(= allowlist 적중). 지금은 항상 false. */
export function isBetaAllowlistedLawdCd(lawdCd: string | null | undefined): boolean {
  return !!lawdCd && lawdCd in ENABLEMENT_BY_LAWDCD;
}

/** 승인된 서울 beta 8구인가(스위치와 무관한 **정적 소속** 판정). */
export function isSeoulBetaDistrict(lawdCd: string | null | undefined): boolean {
  return !!lawdCd && (SEOUL_BETA_LAWDCDS as readonly string[]).includes(lawdCd);
}

// ── SEOUL_BETA_EXPOSURE_LEAK_CLOSE_V1 — 공개 차단 정책(서울 한정) ────────────────
//
// GYEONGGI_PUBLIC_EXPOSURE_GUARD_V1 이후 **공개 표면은 이 deny-list를 쓰지 않는다** — 아래
// `isPublicRegionAllowed`/`publicAllowedLawdCds`(allowlist)를 쓴다. 이 두 함수는 서울 전용 감사
// 스크립트를 위해 남겨 둔다(stats/supply도 GYEONGGI_8_PREVIEW_FINAL_BLOCKER_V1부터 `supply` 축 allowlist를 쓴다).
//
// 이 정책은 **서울에만** 적용한다. 부산은 물론이고 경기·대구 등 다른 지역도 건드리지 않는다:
// 검색/상세는 지금도 전국을 live MOLIT로 응답하는 것이 의도된 동작이고(비부산 **통계**만
// NON_BUSAN_STATS_TRUST_GATE_V1로 닫혀 있다), 여기서 전 지역을 막으면 이번 작업 범위 밖의
// 제품 동작까지 바꾸게 된다. 닫아야 하는 것은 "승인되지 않은 서울"뿐이다.
//
// 접두사(`startsWith('11')`)로 판정하지 않는다 — registry 노드를 거쳐 시도를 확인한 뒤,
// 판정 자체는 축별 enablement에 위임한다. 그래서 allowlist가 유일한 진실 원천으로 남는다.

/**
 * 이 시군구를 해당 기능 축에서 **공개 차단**해야 하는가.
 *
 * 서울이 아니면 항상 false(=이 정책의 대상이 아님). 서울이면 그 축이 열렸는지로만 판정하므로
 *   · beta OFF  → 서울 25구 전부 차단
 *   · beta ON   → 승인 8구만 통과, 강남 11680과 나머지 17구는 계속 차단
 *   · `report`처럼 beta에서도 닫아 둔 축은 8구까지 포함해 **전부** 차단
 * 이 된다.
 */
export function isSeoulPublicBlocked(
  lawdCd: string | null | undefined,
  feature: keyof RegionEnablement = 'app'
): boolean {
  const node = getRegionByLawdCd(lawdCd);
  if (!node || node.sidoCode !== '11') return false;
  return !getRegionEnablement(node.lawdCd)[feature];
}

/**
 * 공개 차단 대상 서울 시군구 코드 목록 — DB 질의의 deny-list로 쓴다.
 * registry의 서울 노드에서 파생하므로 구를 새로 승인해도 목록이 저절로 따라온다.
 */
export function seoulPublicBlockedLawdCds(
  feature: keyof RegionEnablement = 'app'
): readonly string[] {
  return REGION_NODES.filter((n) => n.sidoCode === '11' && !getRegionEnablement(n.lawdCd)[feature])
    .map((n) => n.lawdCd);
}

// ── GYEONGGI_PUBLIC_EXPOSURE_GUARD_V1 — 공개 노출은 allowlist로만 판정한다 ────────────
//
// 위 서울 정책은 "차단된 서울인가?"(deny-list)를 묻는다. 서울이 아니면 무조건 통과라서,
// 경기 master가 생기는 순간 검색·지도·상세·리포트에 경기 단지가 그대로 실린다
// (GYEONGGI_MASTER_SEEDING_AUDIT_V1 §6). 공개 표면은 이제 반대로 묻는다:
// **"이 지역의 이 기능 축이 열려 있는가?"** — 열린 곳은 부산 16구와 서울 beta 8구뿐이고,
// 경기·그 밖의 전국·registry에 없는 코드는 전부 닫힘이다.
//
// 이것은 **공개 노출** 정책이다. 적재·감사 스크립트(데이터 존재)는 이 판정을 쓰지 않는다 —
// DATA_EXISTS ≠ PUBLIC_ALLOWED.

/** 이 시군구의 해당 기능 축이 공개돼 있는가. 모르는 코드·null은 닫힘(false). 이름으로 추측하지 않는다. */
export function isPublicRegionAllowed(
  lawdCd: string | null | undefined,
  feature: keyof RegionEnablement
): boolean {
  return getRegionEnablement(lawdCd)[feature];
}

/**
 * 해당 기능 축이 열린 시군구 코드 전체 — DB 질의의 **allowlist**(`sggCd IN (...)`)로 쓴다.
 * registry에서 파생하므로 새 지역은 enablement를 열어야만 목록에 들어온다.
 */
export function publicAllowedLawdCds(feature: keyof RegionEnablement): readonly string[] {
  return REGION_NODES.filter((n) => getRegionEnablement(n.lawdCd)[feature]).map((n) => n.lawdCd);
}

/**
 * 이 시도를 지역 선택지에서 **통째로 감춰야** 하는가 = 공개된 시군구가 하나도 없는가.
 *
 * 모든 시도에 같은 규칙을 적용한다: 부산(전 구 공개)과 서울(beta 8구)은 보이고,
 * 경기(0구)와 registry에 없는 시도(대구 등, 공개 노드 0)는 감춘다.
 */
export function isSidoPubliclyHidden(
  sidoCode: string | null | undefined,
  feature: keyof RegionEnablement = 'app'
): boolean {
  if (!sidoCode) return true;
  return !REGION_NODES.some((n) => n.sidoCode === sidoCode && getRegionEnablement(n.lawdCd)[feature]);
}

/**
 * 이 시도가 **일부 시군구만** 공개된 상태인가 = "시도 전체" 선택을 허용하면 안 되는가.
 *
 * 부산처럼 전 구가 열린 시도는 false(= "부산광역시 전체" 그대로 동작). 서울은 beta가 켜지면
 * 8/25구만 열리므로 true가 되어 "서울특별시 전체" 버튼이 사라진다 — 부분 집계를 전체인 것처럼
 * 보여 주지 않기 위해서다. beta가 꺼져 있으면 열린 구가 0개라 시도 자체가 목록에 없다.
 */
export function isSidoPartiallyPublic(
  sidoCode: string | null | undefined,
  feature: keyof RegionEnablement = 'app'
): boolean {
  if (!sidoCode) return false;
  const nodes = REGION_NODES.filter((n) => n.sidoCode === sidoCode);
  if (nodes.length === 0) return false;
  const open = nodes.filter((n) => getRegionEnablement(n.lawdCd)[feature]).length;
  return open > 0 && open < nodes.length;
}

/**
 * SEOUL_25_PUBLIC_BETA_PREP_V1 — "OO 전체"(시군구를 특정하지 않는 시도 단위 질의)를 **만들어도 되는가**.
 *
 * 예전에는 선택기가 `!isSidoPartiallyPublic`만 봤다. 그 판정은 "일부만 열렸다"는 **우연한 상태**에 기대므로,
 * 서울 25구가 전부 열리는 순간 false가 되어 "서울특별시 전체"가 되살아난다 — 그런데 서울은 시도 층이 닫혀 있어
 * 시도 단위 질의(통계·피드·DB-first 전부 `getSidoEnablement('11')` 기반)가 **지원되지 않는다**.
 * 그래서 명시적으로 묻는다: 이 시도가 **시도 층에서 통째로 출시**됐고(= 시도 단위 질의 경로가 있다),
 * 공개 구가 있고, 일부만 열린 상태도 아닌가. 지금은 부산만 true다. 서울은 구가 몇 개 열려도 false.
 * 서울 전체 질의 경로를 따로 구현하기 전까지 이 값은 바뀌지 않는다.
 */
export function isSidoWholeQuerySupported(
  sidoCode: string | null | undefined,
  feature: keyof RegionEnablement = 'app'
): boolean {
  if (!sidoCode) return false;
  if (!getSidoEnablement(sidoCode)[feature]) return false;
  return !isSidoPubliclyHidden(sidoCode, feature) && !isSidoPartiallyPublic(sidoCode, feature);
}

export function getSidoEnablement(sidoCode: string | null | undefined): RegionEnablement {
  return (sidoCode && ENABLEMENT_BY_SIDO[sidoCode]) || NOT_ENABLED;
}

/**
 * 모르는 lawdCd는 전부 닫힘으로 본다 — 어떤 지역으로도 fallback하지 않는다.
 *
 * 시군구 allowlist를 **먼저** 본다(SEOUL_MOBILE_BETA_PREP_V1). allowlist가 비어 있으면
 * 예전과 완전히 같은 동작(시도 층 단독)이다.
 */
export function getRegionEnablement(lawdCd: string | null | undefined): RegionEnablement {
  const node = getRegionByLawdCd(lawdCd);
  if (!node) return NOT_ENABLED;
  return ENABLEMENT_BY_LAWDCD[node.lawdCd] ?? getSidoEnablement(node.sidoCode);
}

/** 현재 앱에 공개된 시도 코드 목록. */
export function getEnabledSidoCodes(): readonly string[] {
  return Object.keys(ENABLEMENT_BY_SIDO).filter((code) => ENABLEMENT_BY_SIDO[code].app);
}

/**
 * 특정 기능 축에 대해 열려 있는 지역 노드 목록.
 *
 * **시군구 단위로 판정한다**(SEOUL_MOBILE_BETA_PREP_V1). 예전에는 `getSidoEnablement`를 써서
 * 한 시도가 열리면 그 시도의 모든 구가 딸려 나왔다 — 서울처럼 일부 구만 여는 경우
 * 그 동작은 곧 "승인되지 않은 17개 구까지 노출"을 뜻하므로 per-lawdCd로 바꾼다.
 * 부산은 16구가 모두 시도 층에서 열려 있어 결과가 이전과 동일하다.
 */
export function getEnabledRegions(
  feature: keyof RegionEnablement,
  nodes: readonly RegionNode[]
): readonly RegionNode[] {
  return nodes.filter((n) => getRegionEnablement(n.lawdCd)[feature]);
}

// ── STATS_REGION_ENABLEMENT_MIGRATION_V1 ─────────────────────────────────────
//
// stats 라우트들이 각자 `const BUSAN_SIDO_CODE = '26'` + `lawdCd.startsWith('26')`로
// 판정하던 것을 여기로 모은다. **그 판정의 의미를 정확히 옮기는 것**이 중요하다:
//
//   그 코드는 "이 지역이 출시됐는가"가 아니라
//   "이 지역 실거래를 우리 DB에 적재·유지하고 있어서 DB-first 경로를 타도 되는가"였다.
//   (route 주석: "애초에 데이터가 존재하는 지역(부산)만 DB 경로를 타도록 하는 고정된
//    지역 라우팅이다. 非부산 사용자 동작은 전혀 바뀌지 않는다")
//
// 그래서 stats 지원 여부(`stats` 축)와 **별개의 이름**으로 둔다. 둘을 같은 축으로
// 뭉뚱그리면 지금 live MOLIT로 정상 동작 중인 비부산 요청을 조용히 막게 된다.
//
// NON_BUSAN_STATS_TRUST_GATE_V1 — 이후 승인에 따라 stats 라우트는 `stats` 축으로 먼저 게이트한다
// (region/stats-gate.ts). 비부산 stats는 live MOLIT로 가지 않고 '준비 중'을 받는다. 두 축의 분리는
// 그대로 유지된다 — 게이트는 `stats`, 게이트 뒤의 DB-first/live 선택은 `cronSync`. 서울을 열 때는
// DB 적재가 끝난 뒤 두 축을 함께 연다(stats만 열면 게이트 뒤에서 다시 live 경로로 떨어진다).
// 지도/상세의 /api/transactions는 이 게이트를 쓰지 않는다.
//
// 정책을 두 벌로 만들지 않기 위해 `cronSync` 축에서 파생한다 — 정기 수집을 하는 지역만
// DB가 최신이고, 그 지역이 곧 DB-first가 안전한 지역이다.

/** 이 시도의 실거래를 DB에 유지하고 있는가(= DB-first 경로 적격). */
export function isTradeDbFirstSido(sidoCode: string | null | undefined): boolean {
  return getSidoEnablement(sidoCode).cronSync;
}

/**
 * 이 시군구 코드가 DB-first 적격인가. registry에 없는 코드는 **false**다 —
 * 접두사만 보고 추측하지 않는다(모르는 지역을 DB 경로로 보내면 빈 결과가 "0건"처럼 보인다).
 */
export function isTradeDbFirstLawdCd(lawdCd: string | null | undefined): boolean {
  return getRegionEnablement(lawdCd).cronSync;
}

/** 통계 기능이 이 시도를 지원하는가(large-complex처럼 DB 전용 기능의 게이트). */
export function isStatsEnabledSido(sidoCode: string | null | undefined): boolean {
  return getSidoEnablement(sidoCode).stats;
}

/**
 * 통계 기능이 이 시군구를 지원하는가. registry에 없는 코드는 **false**다 — 접두사로
 * 추측하지 않는다(NON_BUSAN_STATS_TRUST_GATE_V1).
 */
export function isStatsEnabledLawdCd(lawdCd: string | null | undefined): boolean {
  return getRegionEnablement(lawdCd).stats;
}

/** 통계가 지원되는 시도 코드 목록. 현재는 부산 하나뿐이며, 기본값 산출에 쓴다. */
export function getStatsEnabledSidoCodes(): readonly string[] {
  return Object.keys(ENABLEMENT_BY_SIDO).filter((code) => ENABLEMENT_BY_SIDO[code].stats);
}

/** 실거래를 DB에 유지하는 시도 코드 목록(현재 부산뿐). 기본값/상수 파생에 쓴다. */
export function getTradeDbFirstSidoCodes(): readonly string[] {
  return Object.keys(ENABLEMENT_BY_SIDO).filter((code) => ENABLEMENT_BY_SIDO[code].cronSync);
}
