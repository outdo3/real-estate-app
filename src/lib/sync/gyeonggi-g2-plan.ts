/**
 * GYEONGGI_EXPANSION_G2_PLAN_V1 — 경기도 Wave 1 실데이터 수집·적재 실행 계획 및 검증 모듈.
 *
 * 원칙:
 * 1. DB 쓰기 0 / 대량 유료 API 호출 0 / 공개 노출 0 (GYEONGGI_EXPANSION_LAWDCDS=[] 유지)
 * 2. 기존 G1(819853d), 경기 8개 공개구, 서울 25구, 부산 16구, SELLFLOW P8.3-R/GOLD 무영향
 * 3. 좌표(exact_coord_count=0), Score V2(NOT_COVERED), 학군(NOT_COVERED) 정직성 가드 유지
 */

import {
  GYEONGGI_EXPANSION_WAVES,
  GYEONGGI_PUBLIC_8_LAWDCDS,
} from '../region/gyeonggi-g1-readiness';
import { getRegionByLawdCd } from '../region/registry';

export const GYEONGGI_WAVE1_DISTRICTS = [...GYEONGGI_EXPANSION_WAVES.wave1] as const;
export const GYEONGGI_WAVE2_DISTRICTS = [...GYEONGGI_EXPANSION_WAVES.wave2] as const;
export const GYEONGGI_WAVE2_BH_DISTRICTS = [...GYEONGGI_EXPANSION_WAVES.wave2BucheonHwaseong] as const;
export const GYEONGGI_WAVE3_DISTRICTS = [...GYEONGGI_EXPANSION_WAVES.wave3] as const;
export const GYEONGGI_WAVE4_DISTRICTS = [...GYEONGGI_EXPANSION_WAVES.wave4] as const;
export const GYEONGGI_EXISTING_8_DISTRICTS = [...GYEONGGI_PUBLIC_8_LAWDCDS] as const;

export type G2StageId = 'MASTER_SEED' | 'SALE_BACKFILL' | 'RENT_BACKFILL' | 'GYEONGGI8_RENT_SUPPLEMENT';

export interface G2StageEstimate {
  stageId: G2StageId;
  label: string;
  lawdCds: string[];
  fromYm: string; // YYYYMM
  toYm: string;   // YYYYMM
  monthCount: number;
  districtCount: number;
  totalCells: number;
  estimatedRows: number;
  normalMolitCalls: number;
  upperBoundMolitCalls: number;
  kakaoApiCalls: number;
  estimatedMinutes: number;
  estimatedDbSizeMb: number;
  recommendedDailyChunks: number;
}

export interface G2StopConditions {
  reserveCalls: number;
  dailyQuotaLimit: number;
  usableDailyCalls: number;
  maxConsecutiveApiErrors: number;
  requireCompleteStatusForPersist: boolean;
  maxMasterReviewRatio: number;
  abortOnSchemaMismatch: boolean;
}

export interface G2QualityGuard {
  exactCoordCountExpectedAfterG2: number;
  scoreV2Coverage: 'NOT_COVERED';
  schoolZoneCoverage: 'NOT_COVERED';
  publicExposureDefault: 'DISABLED_BY_DEFAULT';
  kakaoEnrichmentIncludedInG2: false;
}

export interface G2RollbackContract {
  strategy: 'SURGICAL_MANIFEST_ONLY';
  forbidPrefixDelete: true;
  manifestKeyFields: readonly ['runId', 'lawdCd', 'dealYmd', 'insertedNaturalKeys'];
  protectedScopes: readonly ['gyeonggi-public-8', 'seoul-25', 'busan-16', 'sellflow-gold-p83'];
}

export interface G2ExecutionPlan {
  planVersion: 'GYEONGGI_EXPANSION_G2_V1';
  asOfYm: string;
  wave1Districts: Array<{ lawdCd: string; name: string }>;
  stages: G2StageEstimate[];
  totalWave1MolitCallsNormal: number;
  totalWave1MolitCallsUpperBound: number;
  totalWave1EstimatedRows: number;
  totalWave1EstimatedDbSizeMb: number;
  totalWave1EstimatedMinutes: number;
  totalKakaoCalls: number;
  stopConditions: G2StopConditions;
  qualityGuard: G2QualityGuard;
  rollbackContract: G2RollbackContract;
}

export const DEFAULT_G2_STOP_CONDITIONS: G2StopConditions = {
  reserveCalls: 2000,
  dailyQuotaLimit: 10000,
  usableDailyCalls: 8000,
  maxConsecutiveApiErrors: 5,
  requireCompleteStatusForPersist: true,
  maxMasterReviewRatio: 0.05,
  abortOnSchemaMismatch: true,
};

export const DEFAULT_G2_QUALITY_GUARD: G2QualityGuard = {
  exactCoordCountExpectedAfterG2: 0,
  scoreV2Coverage: 'NOT_COVERED',
  schoolZoneCoverage: 'NOT_COVERED',
  publicExposureDefault: 'DISABLED_BY_DEFAULT',
  kakaoEnrichmentIncludedInG2: false,
};

export const DEFAULT_G2_ROLLBACK_CONTRACT: G2RollbackContract = {
  strategy: 'SURGICAL_MANIFEST_ONLY',
  forbidPrefixDelete: true,
  manifestKeyFields: ['runId', 'lawdCd', 'dealYmd', 'insertedNaturalKeys'],
  protectedScopes: ['gyeonggi-public-8', 'seoul-25', 'busan-16', 'sellflow-gold-p83'],
};

/**
 * YYYYMM 범위의 월 목록을 생성한다.
 */
export function generateYmRange(fromYm: string, toYm: string): string[] {
  if (!/^\d{6}$/.test(fromYm) || !/^\d{6}$/.test(toYm)) return [];
  const startYear = Number(fromYm.slice(0, 4));
  const startMonth = Number(fromYm.slice(4, 6));
  const endYear = Number(toYm.slice(0, 4));
  const endMonth = Number(toYm.slice(4, 6));
  if (
    startMonth < 1 ||
    startMonth > 12 ||
    endMonth < 1 ||
    endMonth > 12 ||
    startYear * 12 + startMonth > endYear * 12 + endMonth
  ) {
    return [];
  }

  const out: string[] = [];
  let y = startYear;
  let m = startMonth;
  while (y < endYear || (y === endYear && m <= endMonth)) {
    out.push(`${y}${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/**
 * 기준 연월(asOfYm)로부터 N개월 전 시작 연월(YYYYMM)을 계산한다.
 */
export function shiftYm(asOfYm: string, deltaMonths: number): string {
  const y = Number(asOfYm.slice(0, 4));
  const m = Number(asOfYm.slice(4, 6));
  const total = y * 12 + (m - 1) + deltaMonths;
  const targetY = Math.floor(total / 12);
  const targetM = (total % 12) + 1;
  return `${targetY}${String(targetM).padStart(2, '0')}`;
}

function buildStageEstimate(params: {
  stageId: G2StageId;
  label: string;
  lawdCds: string[];
  fromYm: string;
  toYm: string;
  avgRowsPerCell: number;
  avgCallsPerCell: number;
  bytesPerRow: number;
  usableDailyCalls: number;
}): G2StageEstimate {
  const months = generateYmRange(params.fromYm, params.toYm);
  const districtCount = params.lawdCds.length;
  const monthCount = months.length;
  const totalCells = districtCount * monthCount;
  const estimatedRows = Math.round(totalCells * params.avgRowsPerCell);
  const normalMolitCalls = Math.ceil(totalCells * params.avgCallsPerCell);
  const upperBoundMolitCalls = Math.ceil(normalMolitCalls * 1.15);
  // 0.5s network/pacing + 0.01s CPU + 0.04s DB IO per cell
  const totalSeconds = normalMolitCalls * 0.5 + totalCells * 0.05;
  const estimatedMinutes = Math.round((totalSeconds / 60) * 10) / 10;
  const estimatedDbSizeMb = Math.round(((estimatedRows * params.bytesPerRow) / (1024 * 1024)) * 10) / 10;
  const recommendedDailyChunks = Math.max(
    1,
    Math.ceil(upperBoundMolitCalls / params.usableDailyCalls)
  );

  return {
    stageId: params.stageId,
    label: params.label,
    lawdCds: [...params.lawdCds],
    fromYm: params.fromYm,
    toYm: params.toYm,
    monthCount,
    districtCount,
    totalCells,
    estimatedRows,
    normalMolitCalls,
    upperBoundMolitCalls,
    kakaoApiCalls: 0,
    estimatedMinutes,
    estimatedDbSizeMb,
    recommendedDailyChunks,
  };
}

/**
 * 경기도 Wave 1 전체 실행 계획을 산출한다.
 * - Stage 1: Master Seed (24개월 창, Create-Only)
 * - Stage 2: Sale Backfill (200601 ~ asOfYm, 전체 매매 이력)
 * - Stage 3: Rent Backfill (최근 24개월, 전월세 이력)
 * - Stage 4 (옵션): 기존 경기 8개 공개구 전월세 갭 보강 (최근 24개월)
 */
export function buildGyeonggiG2Wave1Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentMonths?: number;
  includeExisting8RentSupplement?: boolean;
  usableDailyCalls?: number;
}): G2ExecutionPlan {
  const asOfYm = options?.asOfYm ?? '202612';
  const saleFromYm = options?.saleFromYm ?? '200601';
  const rentMonths = options?.rentMonths ?? 24;
  const rentFromYm = shiftYm(asOfYm, -(rentMonths - 1));
  const usableDailyCalls = options?.usableDailyCalls ?? DEFAULT_G2_STOP_CONDITIONS.usableDailyCalls;
  const wave1 = [...GYEONGGI_WAVE1_DISTRICTS];

  const stages: G2StageEstimate[] = [
    buildStageEstimate({
      stageId: 'MASTER_SEED',
      label: 'Wave 1 9개구 ApartmentMaster Create-Only 시딩 (최근 24개월)',
      lawdCds: wave1,
      fromYm: rentFromYm,
      toYm: asOfYm,
      avgRowsPerCell: 220, // discovery rows -> ~1,200~1,800 unique masters
      avgCallsPerCell: 1.05,
      bytesPerRow: 512,
      usableDailyCalls,
    }),
    buildStageEstimate({
      stageId: 'SALE_BACKFILL',
      label: 'Wave 1 9개구 매매 실거래 전체 백필 (2006-01 ~ 기준월)',
      lawdCds: wave1,
      fromYm: saleFromYm,
      toYm: asOfYm,
      avgRowsPerCell: 210,
      avgCallsPerCell: 1.05,
      bytesPerRow: 380,
      usableDailyCalls,
    }),
    buildStageEstimate({
      stageId: 'RENT_BACKFILL',
      label: 'Wave 1 9개구 전월세 실거래 백필 (최근 24개월)',
      lawdCds: wave1,
      fromYm: rentFromYm,
      toYm: asOfYm,
      avgRowsPerCell: 550,
      avgCallsPerCell: 1.25,
      bytesPerRow: 400,
      usableDailyCalls,
    }),
  ];

  if (options?.includeExisting8RentSupplement) {
    stages.push(
      buildStageEstimate({
        stageId: 'GYEONGGI8_RENT_SUPPLEMENT',
        label: '기존 경기 8개 공개구 전월세 갭 보강 (최근 24개월, 분리 실행)',
        lawdCds: [...GYEONGGI_EXISTING_8_DISTRICTS],
        fromYm: rentFromYm,
        toYm: asOfYm,
        avgRowsPerCell: 500,
        avgCallsPerCell: 1.22,
        bytesPerRow: 400,
        usableDailyCalls,
      })
    );
  }

  const wave1Stages = stages.filter((s) => s.stageId !== 'GYEONGGI8_RENT_SUPPLEMENT');
  const totalWave1MolitCallsNormal = wave1Stages.reduce((acc, s) => acc + s.normalMolitCalls, 0);
  const totalWave1MolitCallsUpperBound = wave1Stages.reduce((acc, s) => acc + s.upperBoundMolitCalls, 0);
  const totalWave1EstimatedRows = wave1Stages.reduce((acc, s) => acc + s.estimatedRows, 0);
  const totalWave1EstimatedDbSizeMb =
    Math.round(wave1Stages.reduce((acc, s) => acc + s.estimatedDbSizeMb, 0) * 10) / 10;
  const totalWave1EstimatedMinutes =
    Math.round(wave1Stages.reduce((acc, s) => acc + s.estimatedMinutes, 0) * 10) / 10;

  return {
    planVersion: 'GYEONGGI_EXPANSION_G2_V1',
    asOfYm,
    wave1Districts: wave1.map((lawdCd) => {
      const node = getRegionByLawdCd(lawdCd);
      return {
        lawdCd,
        name: node ? node.name : lawdCd,
      };
    }),
    stages,
    totalWave1MolitCallsNormal,
    totalWave1MolitCallsUpperBound,
    totalWave1EstimatedRows,
    totalWave1EstimatedDbSizeMb,
    totalWave1EstimatedMinutes,
    totalKakaoCalls: 0,
    stopConditions: DEFAULT_G2_STOP_CONDITIONS,
    qualityGuard: DEFAULT_G2_QUALITY_GUARD,
    rollbackContract: DEFAULT_G2_ROLLBACK_CONTRACT,
  };
}

/**
 * 경기도 Wave 2 (9개구) 실행 계획을 산출한다. (기존 G2 계획 함수와 동일 엔진 재사용)
 */
function buildWavePlanForDistricts(
  districts: string[],
  labelPrefix: string,
  saleAvgRows: number,
  saleAvgCalls: number,
  rentAvgRows: number,
  rentAvgCalls: number,
  options?: {
    asOfYm?: string;
    saleFromYm?: string;
    rentMonths?: number;
    usableDailyCalls?: number;
  }
): G2ExecutionPlan {
  const asOfYm = options?.asOfYm ?? '202612';
  const saleFromYm = options?.saleFromYm ?? '200601';
  const rentMonths = options?.rentMonths ?? 24;
  const rentFromYm = shiftYm(asOfYm, -(rentMonths - 1));
  const usableDailyCalls = options?.usableDailyCalls ?? DEFAULT_G2_STOP_CONDITIONS.usableDailyCalls;

  const stages: G2StageEstimate[] = [
    buildStageEstimate({
      stageId: 'SALE_BACKFILL',
      label: `${labelPrefix} ${districts.length}개 지역 매매 실거래 전체 백필 + Create-Only 마스터 동시 시딩 (2006-01 ~ 기준월)`,
      lawdCds: districts,
      fromYm: saleFromYm,
      toYm: asOfYm,
      avgRowsPerCell: saleAvgRows,
      avgCallsPerCell: saleAvgCalls,
      bytesPerRow: 380,
      usableDailyCalls,
    }),
    buildStageEstimate({
      stageId: 'RENT_BACKFILL',
      label: `${labelPrefix} ${districts.length}개 지역 전월세 실거래 백필 (최근 24개월)`,
      lawdCds: districts,
      fromYm: rentFromYm,
      toYm: asOfYm,
      avgRowsPerCell: rentAvgRows,
      avgCallsPerCell: rentAvgCalls,
      bytesPerRow: 400,
      usableDailyCalls,
    }),
  ];

  const totalWave1MolitCallsNormal = stages.reduce((acc, s) => acc + s.normalMolitCalls, 0);
  const totalWave1MolitCallsUpperBound = stages.reduce((acc, s) => acc + s.upperBoundMolitCalls, 0);
  const totalWave1EstimatedRows = stages.reduce((acc, s) => acc + s.estimatedRows, 0);
  const totalWave1EstimatedDbSizeMb =
    Math.round(stages.reduce((acc, s) => acc + s.estimatedDbSizeMb, 0) * 10) / 10;
  const totalWave1EstimatedMinutes =
    Math.round(stages.reduce((acc, s) => acc + s.estimatedMinutes, 0) * 10) / 10;

  return {
    planVersion: 'GYEONGGI_EXPANSION_G2_V1',
    asOfYm,
    wave1Districts: districts.map((lawdCd) => {
      const node = getRegionByLawdCd(lawdCd);
      return {
        lawdCd,
        name: node ? node.name : lawdCd,
      };
    }),
    stages,
    totalWave1MolitCallsNormal,
    totalWave1MolitCallsUpperBound,
    totalWave1EstimatedRows,
    totalWave1EstimatedDbSizeMb,
    totalWave1EstimatedMinutes,
    totalKakaoCalls: 0,
    stopConditions: DEFAULT_G2_STOP_CONDITIONS,
    qualityGuard: DEFAULT_G2_QUALITY_GUARD,
    rollbackContract: DEFAULT_G2_ROLLBACK_CONTRACT,
  };
}

export function buildGyeonggiG5Wave2Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentMonths?: number;
  usableDailyCalls?: number;
}): G2ExecutionPlan {
  return buildWavePlanForDistricts([...GYEONGGI_WAVE2_DISTRICTS], 'Wave 2', 230, 1.08, 600, 1.28, options);
}

/** G6 Wave 3 8개 지역 실행 계획(매매 전체 + 전월세 24개월, 15% 여유 포함 상한 2,800회). */
export function buildGyeonggiG6Wave3Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentMonths?: number;
  usableDailyCalls?: number;
}): G2ExecutionPlan {
  return buildWavePlanForDistricts([...GYEONGGI_WAVE3_DISTRICTS], 'Wave 3', 397, 1.09, 540, 1.20, options);
}

/** G7 Wave 4 8개 지역 실행 계획(매매 전체 + 전월세 24개월, 15% 여유 포함 상한 2,600회). */
export function buildGyeonggiG7Wave4Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentMonths?: number;
  usableDailyCalls?: number;
}): G2ExecutionPlan {
  return buildWavePlanForDistricts([...GYEONGGI_WAVE4_DISTRICTS], 'Wave 4', 95, 1.01, 115, 1.01, options);
}

/**
 * Resume / Checkpoint 무결성 판정:
 * 이미 COMPLETE로 기록된 셀은 스킵하고, PARTIAL/ERROR/미실행 셀만 재실행 대상으로 반환한다.
 */
export function filterPendingCells(
  allCells: Array<{ lawdCd: string; dealYmd: string }>,
  completedCellKeys: ReadonlySet<string>
): Array<{ lawdCd: string; dealYmd: string }> {
  return allCells.filter((cell) => !completedCellKeys.has(`${cell.lawdCd}:${cell.dealYmd}`));
}

/**
 * Surgical Rollback 범위 검증:
 * 반드시 runId와 명시된 Wave 1 lawdCd만 포함해야 하며, 보호 대상 지역을 포함하면 거부한다.
 */
export function validateSurgicalRollbackManifest(manifest: {
  runId: string;
  lawdCd: string;
  insertedNaturalKeys: readonly string[];
}): { ok: boolean; reason?: string } {
  if (!manifest.runId || manifest.runId.trim().length < 6) {
    return { ok: false, reason: 'INVALID_RUN_ID' };
  }
  const expansionSet = new Set<string>([
    ...GYEONGGI_WAVE1_DISTRICTS,
    ...GYEONGGI_WAVE2_DISTRICTS,
    ...GYEONGGI_WAVE2_BH_DISTRICTS,
    ...GYEONGGI_WAVE3_DISTRICTS,
    ...GYEONGGI_WAVE4_DISTRICTS,
  ]);
  if (!expansionSet.has(manifest.lawdCd)) {
    return { ok: false, reason: `PROTECTED_OR_OUT_OF_WAVE1_DISTRICT:${manifest.lawdCd}` };
  }
  if (manifest.insertedNaturalKeys.length === 0) {
    return { ok: false, reason: 'EMPTY_INSERTED_KEYS' };
  }
  return { ok: true };
}
