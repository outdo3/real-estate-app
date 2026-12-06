// GYEONGGI_EXPANSION_G1 — 경기도 전체(42개 MOLIT leaf 시군구) 데이터 완전성 평가 및 G2 확장 웨이브 단일 정본.
//
// 이 파일은 정적 정책·순수 평가기만 담는다(DB/네트워크/fs 미사용).
// 지역명만 보고 READY 판정을 내리지 않으며, 실제 DB 적재·검증 수치(마스터·좌표·매매·전월세·동기화 셀)가
// 기준을 통과한 경우에만 단계별 준비 상태를 판정한다.

import { getMolitLeafRegions } from './registry';

/** 현재 운영 공개된 경기 1차 8개 시군구(기존 GYEONGGI_BETA_LAWDCDS와 동일). */
export const GYEONGGI_PUBLIC_8_LAWDCDS = [
  '41111', // 수원시 장안구
  '41113', // 수원시 권선구
  '41115', // 수원시 팔달구
  '41117', // 수원시 영통구
  '41131', // 성남시 수정구
  '41133', // 성남시 중원구
  '41150', // 의정부시
  '41210', // 광명시
] as const;

/**
 * G1~G2 확장 웨이브별 경기 미공개 34개 MOLIT leaf 시군구 분할(60초 cron/배치 한도 준수: 웨이브당 8~9개).
 * - wave1: 우선 확장 후보 핵심 9곳 (성남 분당, 용인 수지·기흥, 하남, 과천, 안양 만안·동안, 고양 일산동·일산서)
 * - wave2: 수도권 주요 대단지·신도시 7곳 (고양 덕양, 남양주, 시흥, 군포, 의왕, 용인 처인, 김포)
 * - wave2BucheonHwaseong: 부천 3개구(41192/41194/41196) + 화성 4개구(41591/41593/41595/41597) = 7곳 (2024/2026 행정구역 개편 반영)
 * - wave3: 경기 중부·남부·동부 8곳 (평택, 안산 상록·단원, 구리, 오산, 파주, 광주, 양주)
 * - wave4: 외곽 시·군 8곳 (동두천, 이천, 안성, 포천, 여주, 연천, 가평, 양평)
 */
export const GYEONGGI_EXPANSION_WAVES = {
  wave1: ['41135', '41171', '41173', '41285', '41287', '41290', '41450', '41463', '41465'],
  wave2: ['41281', '41360', '41390', '41410', '41430', '41461', '41570'],
  wave2BucheonHwaseong: ['41192', '41194', '41196', '41591', '41593', '41595', '41597'],
  wave3: ['41220', '41271', '41273', '41310', '41370', '41480', '41610', '41630'],
  wave4: ['41250', '41500', '41550', '41650', '41670', '41800', '41820', '41830'],
} as const;

export type GyeonggiExpansionWave = keyof typeof GYEONGGI_EXPANSION_WAVES;

/** 경기도 전체 42개 MOLIT leaf 시군구 코드(registry 파생). */
export const GYEONGGI_ALL_LEAF_LAWDCDS: readonly string[] = getMolitLeafRegions('41').map((n) => n.lawdCd);

export interface GyeonggiDistrictMetrics {
  lawdCd: string;
  masterCount: number;
  coordCount: number;
  exactCoordCount: number;
  householdCount: number;
  saleCount: number;
  saleWithAptSeqCount: number;
  saleCompleteCells: number;
  rentCount: number;
  rentWithAptSeqCount: number;
  locationFeatureCount: number;
  schoolCount: number;
  presaleCount: number;
}

export type GyeonggiReadinessTier =
  | 'PUBLIC_8_SALE_ONLY'
  | 'READY_FOR_PREVIEW_BETA'
  | 'PARTIAL_DATA'
  | 'NOT_SEEDED';

export interface GyeonggiDistrictReadiness {
  lawdCd: string;
  tier: GyeonggiReadinessTier;
  coordCoverageRate: number;
  saleAptSeqLinkRate: number;
  rentAptSeqLinkRate: number;
  saleBetaReady: boolean;
  rentReady: boolean;
  scoreV2Ready: boolean;
  onePageReportReady: boolean;
  supplyReady: boolean;
  missingRequirements: string[];
}

const MIN_SALE_COMPLETE_CELLS = 12;
const MIN_COORD_COVERAGE_RATE = 0.9;
const MIN_APTSEQ_LINK_RATE = 0.99;

/**
 * 단일 경기 시군구의 DB 실측 지표를 바탕으로 기능별 확장 가능 여부를 판정한다(순수 함수).
 * 이름이나 웨이브 소속만으로 READY를 부여하지 않는다.
 */
export function evaluateGyeonggiDistrictReadiness(m: GyeonggiDistrictMetrics): GyeonggiDistrictReadiness {
  const isPublic8 = (GYEONGGI_PUBLIC_8_LAWDCDS as readonly string[]).includes(m.lawdCd);
  const coordCoverageRate = m.masterCount > 0 ? m.coordCount / m.masterCount : 0;
  const saleAptSeqLinkRate = m.saleCount > 0 ? m.saleWithAptSeqCount / m.saleCount : 0;
  const rentAptSeqLinkRate = m.rentCount > 0 ? m.rentWithAptSeqCount / m.rentCount : 0;

  const missing: string[] = [];
  if (m.masterCount === 0) missing.push('APARTMENT_MASTER');
  else if (coordCoverageRate < MIN_COORD_COVERAGE_RATE) missing.push('MASTER_COORDS');
  if (m.saleCount === 0) missing.push('SALE_TRADES');
  else if (saleAptSeqLinkRate < MIN_APTSEQ_LINK_RATE) missing.push('SALE_APTSEQ_LINK');
  if (m.saleCompleteCells < MIN_SALE_COMPLETE_CELLS) missing.push('SALE_SYNC_CELLS');
  if (m.rentCount === 0) missing.push('RENT_TRADES');
  if (m.locationFeatureCount === 0) missing.push('SCORE_V2_LOCATION_FEATURES');
  if (m.schoolCount === 0) missing.push('SCHOOL_DATA');
  if (m.presaleCount === 0) missing.push('PRESALE_SUPPLY');

  const saleBetaReady =
    m.masterCount > 0 &&
    coordCoverageRate >= MIN_COORD_COVERAGE_RATE &&
    m.saleCount > 0 &&
    saleAptSeqLinkRate >= MIN_APTSEQ_LINK_RATE &&
    m.saleCompleteCells >= MIN_SALE_COMPLETE_CELLS;

  const rentReady = m.rentCount > 0 && rentAptSeqLinkRate >= MIN_APTSEQ_LINK_RATE;
  const scoreV2Ready = m.masterCount > 0 && m.locationFeatureCount > 0;
  const onePageReportReady = saleBetaReady && rentReady && scoreV2Ready;
  const supplyReady = m.presaleCount > 0;

  let tier: GyeonggiReadinessTier;
  if (isPublic8 && saleBetaReady) {
    tier = 'PUBLIC_8_SALE_ONLY';
  } else if (m.masterCount === 0 && m.saleCount === 0) {
    tier = 'NOT_SEEDED';
  } else if (saleBetaReady) {
    tier = 'READY_FOR_PREVIEW_BETA';
  } else {
    tier = 'PARTIAL_DATA';
  }

  return {
    lawdCd: m.lawdCd,
    tier,
    coordCoverageRate: Number(coordCoverageRate.toFixed(4)),
    saleAptSeqLinkRate: Number(saleAptSeqLinkRate.toFixed(4)),
    rentAptSeqLinkRate: Number(rentAptSeqLinkRate.toFixed(4)),
    saleBetaReady,
    rentReady,
    scoreV2Ready,
    onePageReportReady,
    supplyReady,
    missingRequirements: missing,
  };
}
