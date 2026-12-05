/**
 * GYEONGGI_EXPANSION_G3_ENRICHMENT_V1 — 경기도 Wave 1 좌표 확보(G3-A) 및 전월세 미연결 마스터 보완(G3-B) 순수 로직.
 *
 * 원칙:
 * 1. G3-A: 실제 단지 주소(sggCd + umdName + jibun) 기반 양방향 필지 검증 좌표만 인정.
 *    시군구 중심 좌표 / 미검증 좌표는 지도 마커 및 EXACT 등급으로 절대 사용하지 않는다.
 * 2. G3-B: 공식 aptSeq 일치 기반 Create-Only 마스터 생성 후보만 도출한다.
 *    단지명 유사성만으로 거래를 임의 연결하지 않는다.
 * 3. 운영 DB 쓰기 및 대량 유료 API 호출은 별도 승인 전 0건 유지.
 */

import { getRegionByLawdCd } from '../region/registry';
import { normalizeName } from '../../../scripts/seoul-master-seed-plan-logic';

export type G3CoordQuality = 'exact' | 'normalized' | 'failed' | 'unverified';

export interface G3MasterCoordCandidate {
  id: number;
  aptSeq: string;
  name: string;
  sggCd: string;
  umdName: string | null;
  jibun: string | null;
  latitude: number | null;
  longitude: number | null;
  geocodeQuality: string | null;
}

export interface G3GeocodingPlan {
  totalMasters: number;
  alreadyVerifiedCount: number;
  freeCacheMatchedCount: number;
  kakaoGeocodingRequiredCount: number;
  estimatedKakaoApiCalls: number;
  missingAddressCount: number;
  queries: Array<{
    aptSeq: string;
    sggCd: string;
    addressQuery: string;
  }>;
}

/**
 * 지도 마커로 안전하게 표시 가능한 좌표인지 판정한다.
 * 미확인(null) 또는 failed 등급 좌표는 지도 표시에서 제외한다.
 */
export function isSafeRenderableMasterCoord(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  geocodeQuality?: string | null
): boolean {
  if (latitude == null || longitude == null) return false;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (latitude === 0 || longitude === 0) return false;
  if (geocodeQuality === 'failed' || geocodeQuality === 'unverified') return false;
  return true;
}

/**
 * 미확인 좌표를 제외한 안전한 지도 마커 목록만 반환한다.
 */
export function filterRenderableMapMarkers<
  T extends { latitude: number | null; longitude: number | null; geocodeQuality?: string | null },
>(items: readonly T[]): T[] {
  return items.filter((item) =>
    isSafeRenderableMasterCoord(item.latitude, item.longitude, item.geocodeQuality)
  );
}

/**
 * G3-A: Wave 1 신규 마스터의 좌표 확보 가능량 및 Kakao 지오코딩 필요량을 산출한다.
 * (지오코딩 1건당 순방향 주소검색 + 역지오코딩 필지검증 = 2회 호출 기준)
 */
export function buildG3GeocodingPlan(
  masters: readonly G3MasterCoordCandidate[],
  freeCoordCache: ReadonlyMap<string, { latitude: number; longitude: number; quality: 'exact' | 'normalized' }> = new Map()
): G3GeocodingPlan {
  let alreadyVerifiedCount = 0;
  let freeCacheMatchedCount = 0;
  let missingAddressCount = 0;
  const queries: G3GeocodingPlan['queries'] = [];

  for (const m of masters) {
    if (isSafeRenderableMasterCoord(m.latitude, m.longitude, m.geocodeQuality)) {
      alreadyVerifiedCount++;
      continue;
    }
    if (freeCoordCache.has(m.aptSeq)) {
      freeCacheMatchedCount++;
      continue;
    }
    if (!m.umdName || !m.jibun) {
      missingAddressCount++;
      continue;
    }
    const region = getRegionByLawdCd(m.sggCd);
    const sigungu = region ? region.name : '';
    queries.push({
      aptSeq: m.aptSeq,
      sggCd: m.sggCd,
      addressQuery: `경기도 ${sigungu} ${m.umdName} ${m.jibun}`.replace(/\s+/g, ' ').trim(),
    });
  }

  return {
    totalMasters: masters.length,
    alreadyVerifiedCount,
    freeCacheMatchedCount,
    kakaoGeocodingRequiredCount: queries.length,
    estimatedKakaoApiCalls: queries.length * 2,
    missingAddressCount,
    queries,
  };
}

export type G3UnlinkedRentCause =
  | 'RENT_ONLY_MISSING_MASTER'
  | 'DIFFERENT_APTSEQ_SAME_JIBUN'
  | 'MISSING_APTSEQ_UNMATCHABLE';

export interface G3UnlinkedRentComplexSummary {
  lawdCd: string;
  aptSeq: string | null;
  aptName: string;
  dong: string;
  jibun: string | null;
  buildYear: number | null;
  rentCount: number;
}

export interface G3RentMasterCreateCandidate {
  aptSeq: string;
  name: string;
  normalizedName: string;
  sido: string;
  sigungu: string | null;
  sggCd: string;
  umdName: string;
  jibun: string | null;
  buildYear: number | null;
  latitude: null;
  longitude: null;
  geocodeQuality: null;
  sourceRentCount: number;
  cause: G3UnlinkedRentCause;
}

/**
 * G3-B: 미연결 전월세 단지의 원인을 분류하고, 공식 aptSeq가 있는 경우에만
 * Create-Only ApartmentMaster 생성 후보를 반환한다.
 * 이름 유사성 기반 임의 매칭은 절대 수행하지 않는다.
 */
export function planRentMasterEnrichment(
  unlinkedComplexes: readonly G3UnlinkedRentComplexSummary[],
  existingMasterAptSeqs: ReadonlySet<string>,
  existingJibunKeys: ReadonlySet<string> = new Set()
): {
  candidates: G3RentMasterCreateCandidate[];
  unmatchableCount: number;
  deterministicLinkableRows: number;
  unmatchableRows: number;
} {
  const candidates: G3RentMasterCreateCandidate[] = [];
  let unmatchableCount = 0;
  let deterministicLinkableRows = 0;
  let unmatchableRows = 0;

  for (const item of unlinkedComplexes) {
    if (!item.aptSeq || item.aptSeq.trim() === '') {
      unmatchableCount++;
      unmatchableRows += item.rentCount;
      continue;
    }
    if (existingMasterAptSeqs.has(item.aptSeq)) {
      continue;
    }

    const jibunKey = item.jibun ? `${item.lawdCd}|${item.dong}|${item.jibun}` : null;
    const cause: G3UnlinkedRentCause =
      jibunKey && existingJibunKeys.has(jibunKey)
        ? 'DIFFERENT_APTSEQ_SAME_JIBUN'
        : 'RENT_ONLY_MISSING_MASTER';

    const region = getRegionByLawdCd(item.lawdCd);
    candidates.push({
      aptSeq: item.aptSeq,
      name: item.aptName,
      normalizedName: normalizeName(item.aptName),
      sido: '경기도',
      sigungu: region ? region.name : null,
      sggCd: item.lawdCd,
      umdName: item.dong,
      jibun: item.jibun,
      buildYear: item.buildYear,
      latitude: null,
      longitude: null,
      geocodeQuality: null,
      sourceRentCount: item.rentCount,
      cause,
    });
    deterministicLinkableRows += item.rentCount;
  }

  return {
    candidates,
    unmatchableCount,
    deterministicLinkableRows,
    unmatchableRows,
  };
}
