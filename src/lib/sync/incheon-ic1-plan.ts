/**
 * INCHEON_EXPANSION_IC1_PLAN_V1 — 인천광역시 2군 9구(11개 지역) 실데이터 수집 계획 및 검증 모듈.
 *
 * 기존 경기도 G2/G6 계획 엔진(generateYmRange, filterPendingCells, stop/quality guard)을
 * 재사용하며, 2026-07-01 행정구역 개편(제물포구/영종구/서해구/검단구)의 이력 연속성을 보장한다.
 */

import {
  DEFAULT_G2_QUALITY_GUARD,
  DEFAULT_G2_STOP_CONDITIONS,
  generateYmRange,
  type G2QualityGuard,
  type G2StopConditions,
} from './gyeonggi-g2-plan';
import {
  INCHEON_ALL_11_DISTRICTS,
  INCHEON_DISTRICT_NAMES,
  INCHEON_LEGACY_PRE_202607_CODES,
  INCHEON_REORG_EFFECTIVE_YM,
  INCHEON_WAVE1_STABLE_DISTRICTS,
  INCHEON_WAVE2_REORG_NEW_DISTRICTS,
} from '../region/incheon-ic1-readiness';

export interface IncheonCellWindow {
  lawdCds: readonly string[];
  fromYm: string;
  toYm: string;
  monthCount: number;
  cellCount: number;
}

export interface IncheonStagePlan {
  stageId: 'SALE_BACKFILL' | 'RENT_BACKFILL';
  label: string;
  windows: IncheonCellWindow[];
  totalCells: number;
  estimatedRows: number;
  normalMolitCalls: number;
  upperBoundMolitCalls: number;
  estimatedMinutes: number;
  estimatedDbSizeMb: number;
}

export interface IncheonDistrictEstimate {
  lawdCd: string;
  name: string;
  wave: 'wave1' | 'wave2-legacy' | 'wave2-new';
  saleCells: number;
  rentCells: number;
  totalCells: number;
  normalMolitCalls: number;
  upperBoundMolitCalls: number;
  estimatedRows: number;
  estimatedDbSizeMb: number;
}

export interface IncheonIc1WavePlan {
  planVersion: 'INCHEON_EXPANSION_IC1_V1';
  wave: 'wave1' | 'wave2' | 'all';
  asOfYm: string;
  reorgEffectiveYm: string;
  targetDistricts: Array<{ lawdCd: string; name: string }>;
  perDistrictEstimates: IncheonDistrictEstimate[];
  stages: IncheonStagePlan[];
  totalCells: number;
  totalMolitCallsNormal: number;
  totalMolitCallsUpperBound: number;
  totalEstimatedRows: number;
  totalEstimatedDbSizeMb: number;
  totalEstimatedMinutes: number;
  stopConditions: G2StopConditions;
  qualityGuard: G2QualityGuard;
}

function buildWindow(lawdCds: readonly string[], fromYm: string, toYm: string): IncheonCellWindow {
  const months = generateYmRange(fromYm, toYm);
  return {
    lawdCds: [...lawdCds],
    fromYm,
    toYm,
    monthCount: months.length,
    cellCount: lawdCds.length * months.length,
  };
}

function summarizeStage(params: {
  stageId: 'SALE_BACKFILL' | 'RENT_BACKFILL';
  label: string;
  windows: IncheonCellWindow[];
  avgRowsPerCell: number;
  avgCallsPerCell: number;
  bytesPerRow: number;
}): IncheonStagePlan {
  const totalCells = params.windows.reduce((acc, w) => acc + w.cellCount, 0);
  const estimatedRows = Math.round(totalCells * params.avgRowsPerCell);
  const normalMolitCalls = Math.ceil(totalCells * params.avgCallsPerCell);
  const upperBoundMolitCalls = Math.ceil(normalMolitCalls * 1.15);
  const estimatedMinutes = Math.round(((normalMolitCalls * 0.25) / 60) * 10) / 10;
  const estimatedDbSizeMb = Math.round(((estimatedRows * params.bytesPerRow) / (1024 * 1024)) * 10) / 10;

  return {
    stageId: params.stageId,
    label: params.label,
    windows: params.windows,
    totalCells,
    estimatedRows,
    normalMolitCalls,
    upperBoundMolitCalls,
    estimatedMinutes,
    estimatedDbSizeMb,
  };
}

/**
 * Wave 1 (코드 불변 7개 구·군: 28177, 28185, 28200, 28237, 28245, 28710, 28720) 수집 계획.
 */
export function buildIncheonIc1Wave1Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentFromYm?: string;
}): IncheonIc1WavePlan {
  const asOfYm = options?.asOfYm ?? '202612';
  const saleFromYm = options?.saleFromYm ?? '200601';
  const rentFromYm = options?.rentFromYm ?? '202501';

  const stages: IncheonStagePlan[] = [
    summarizeStage({
      stageId: 'SALE_BACKFILL',
      label: '인천 Wave 1 (불변 7개 구·군) 매매 전체 이력 백필',
      windows: [buildWindow(INCHEON_WAVE1_STABLE_DISTRICTS, saleFromYm, asOfYm)],
      avgRowsPerCell: 220,
      avgCallsPerCell: 1.05,
      bytesPerRow: 520,
    }),
    summarizeStage({
      stageId: 'RENT_BACKFILL',
      label: '인천 Wave 1 (불변 7개 구·군) 전월세 최근 24개월 백필',
      windows: [buildWindow(INCHEON_WAVE1_STABLE_DISTRICTS, rentFromYm, asOfYm)],
      avgRowsPerCell: 420,
      avgCallsPerCell: 1.15,
      bytesPerRow: 400,
    }),
  ];

  return finalizePlan('wave1', asOfYm, [...INCHEON_WAVE1_STABLE_DISTRICTS], stages);
}

/**
 * Wave 2 (2026-07-01 개편 4개 신설구: 28125, 28155, 28275, 28290 + 구코드 3개 이력 연결) 수집 계획.
 * - 202606 이하: 종전 3개 코드(28110, 28140, 28260)로 중복·누락 없이 조회
 * - 202607 이상: 신설 4개 코드(28125, 28155, 28275, 28290)로 조회
 */
export function buildIncheonIc1Wave2Plan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentFromYm?: string;
}): IncheonIc1WavePlan {
  const asOfYm = options?.asOfYm ?? '202612';
  const saleFromYm = options?.saleFromYm ?? '200601';
  const rentFromYm = options?.rentFromYm ?? '202501';

  const stages: IncheonStagePlan[] = [
    summarizeStage({
      stageId: 'SALE_BACKFILL',
      label: '인천 Wave 2 (개편 4개 신설구 + 구코드 3개 이력 분할) 매매 전체 이력 백필',
      windows: [
        buildWindow(INCHEON_LEGACY_PRE_202607_CODES, saleFromYm, '202606'),
        buildWindow(INCHEON_WAVE2_REORG_NEW_DISTRICTS, INCHEON_REORG_EFFECTIVE_YM, asOfYm),
      ],
      avgRowsPerCell: 210,
      avgCallsPerCell: 1.05,
      bytesPerRow: 520,
    }),
    summarizeStage({
      stageId: 'RENT_BACKFILL',
      label: '인천 Wave 2 (개편 4개 신설구 + 구코드 3개 이력 분할) 전월세 24개월 백필',
      windows: [
        buildWindow(INCHEON_LEGACY_PRE_202607_CODES, rentFromYm, '202606'),
        buildWindow(INCHEON_WAVE2_REORG_NEW_DISTRICTS, INCHEON_REORG_EFFECTIVE_YM, asOfYm),
      ],
      avgRowsPerCell: 380,
      avgCallsPerCell: 1.15,
      bytesPerRow: 400,
    }),
  ];

  return finalizePlan('wave2', asOfYm, [...INCHEON_WAVE2_REORG_NEW_DISTRICTS], stages);
}

/** 인천 IC1 전체(Wave 1 + Wave 2) 통합 실행 계획. */
export function buildIncheonIc1AllPlan(options?: {
  asOfYm?: string;
  saleFromYm?: string;
  rentFromYm?: string;
}): IncheonIc1WavePlan {
  const w1 = buildIncheonIc1Wave1Plan(options);
  const w2 = buildIncheonIc1Wave2Plan(options);
  const stages: IncheonStagePlan[] = [
    summarizeStage({
      stageId: 'SALE_BACKFILL',
      label: '인천 IC1 전체(2군 9구 + 구코드 분할) 매매 전체 이력 백필',
      windows: [...w1.stages[0].windows, ...w2.stages[0].windows],
      avgRowsPerCell: 217,
      avgCallsPerCell: 1.05,
      bytesPerRow: 520,
    }),
    summarizeStage({
      stageId: 'RENT_BACKFILL',
      label: '인천 IC1 전체(2군 9구 + 구코드 분할) 전월세 24개월 백필',
      windows: [...w1.stages[1].windows, ...w2.stages[1].windows],
      avgRowsPerCell: 407,
      avgCallsPerCell: 1.15,
      bytesPerRow: 400,
    }),
  ];

  return finalizePlan('all', w1.asOfYm, [...INCHEON_ALL_11_DISTRICTS], stages);
}

function buildPerDistrictEstimates(stages: IncheonStagePlan[]): IncheonDistrictEstimate[] {
  const byCode = new Map<string, IncheonDistrictEstimate>();
  const legacySet = new Set<string>(INCHEON_LEGACY_PRE_202607_CODES);
  const newSet = new Set<string>(INCHEON_WAVE2_REORG_NEW_DISTRICTS);

  for (const stage of stages) {
    const isSale = stage.stageId === 'SALE_BACKFILL';
    const avgRows = stage.totalCells > 0 ? stage.estimatedRows / stage.totalCells : 0;
    const avgCalls = stage.totalCells > 0 ? stage.normalMolitCalls / stage.totalCells : 1;
    const bytesPerRow = isSale ? 520 : 400;

    for (const w of stage.windows) {
      for (const lawdCd of w.lawdCds) {
        const existing = byCode.get(lawdCd) ?? {
          lawdCd,
          name: INCHEON_DISTRICT_NAMES[lawdCd] ?? lawdCd,
          wave: legacySet.has(lawdCd) ? 'wave2-legacy' : newSet.has(lawdCd) ? 'wave2-new' : 'wave1',
          saleCells: 0,
          rentCells: 0,
          totalCells: 0,
          normalMolitCalls: 0,
          upperBoundMolitCalls: 0,
          estimatedRows: 0,
          estimatedDbSizeMb: 0,
        };
        if (isSale) existing.saleCells += w.monthCount;
        else existing.rentCells += w.monthCount;
        existing.totalCells += w.monthCount;
        const calls = Math.ceil(w.monthCount * avgCalls);
        const rows = Math.round(w.monthCount * avgRows);
        existing.normalMolitCalls += calls;
        existing.upperBoundMolitCalls += Math.ceil(calls * 1.15);
        existing.estimatedRows += rows;
        existing.estimatedDbSizeMb =
          Math.round((existing.estimatedDbSizeMb + (rows * bytesPerRow) / (1024 * 1024)) * 10) / 10;
        byCode.set(lawdCd, existing);
      }
    }
  }
  return Array.from(byCode.values());
}

/** 개편 전(<=202606)과 개편 후(>=202607) 수집 창이 겹치지 않는지 검증한다. */
export function assertNoOverlappingReorgWindows(plan: IncheonIc1WavePlan): boolean {
  const legacySet = new Set<string>(INCHEON_LEGACY_PRE_202607_CODES);
  const newSet = new Set<string>(INCHEON_WAVE2_REORG_NEW_DISTRICTS);
  for (const stage of plan.stages) {
    for (const w of stage.windows) {
      for (const code of w.lawdCds) {
        if (legacySet.has(code) && w.toYm >= plan.reorgEffectiveYm) return false;
        if (newSet.has(code) && w.fromYm < plan.reorgEffectiveYm) return false;
      }
    }
  }
  return true;
}

function finalizePlan(
  wave: 'wave1' | 'wave2' | 'all',
  asOfYm: string,
  lawdCds: string[],
  stages: IncheonStagePlan[]
): IncheonIc1WavePlan {
  return {
    planVersion: 'INCHEON_EXPANSION_IC1_V1',
    wave,
    asOfYm,
    reorgEffectiveYm: INCHEON_REORG_EFFECTIVE_YM,
    targetDistricts: lawdCds.map((lawdCd) => ({
      lawdCd,
      name: INCHEON_DISTRICT_NAMES[lawdCd] ?? lawdCd,
    })),
    perDistrictEstimates: buildPerDistrictEstimates(stages),
    stages,
    totalCells: stages.reduce((acc, s) => acc + s.totalCells, 0),
    totalMolitCallsNormal: stages.reduce((acc, s) => acc + s.normalMolitCalls, 0),
    totalMolitCallsUpperBound: stages.reduce((acc, s) => acc + s.upperBoundMolitCalls, 0),
    totalEstimatedRows: stages.reduce((acc, s) => acc + s.estimatedRows, 0),
    totalEstimatedDbSizeMb: Math.round(stages.reduce((acc, s) => acc + s.estimatedDbSizeMb, 0) * 10) / 10,
    totalEstimatedMinutes: Math.round(stages.reduce((acc, s) => acc + s.estimatedMinutes, 0) * 10) / 10,
    stopConditions: DEFAULT_G2_STOP_CONDITIONS,
    qualityGuard: DEFAULT_G2_QUALITY_GUARD,
  };
}

/**
 * 인천 IC1 셀 목록을 중복 없이 결정론적으로 펼친다.
 */
export function expandIncheonStageCells(stage: IncheonStagePlan): Array<{ lawdCd: string; dealYmd: string }> {
  const seen = new Set<string>();
  const cells: Array<{ lawdCd: string; dealYmd: string }> = [];
  for (const w of stage.windows) {
    const months = generateYmRange(w.fromYm, w.toYm);
    for (const lawdCd of w.lawdCds) {
      for (const dealYmd of months) {
        const key = `${lawdCd}:${dealYmd}`;
        if (!seen.has(key)) {
          seen.add(key);
          cells.push({ lawdCd, dealYmd });
        }
      }
    }
  }
  return cells;
}

/**
 * 인천 IC1 Surgical Rollback 범위 검증:
 * 인천 11개 현행 코드 + 3개 개편 전 이력 코드만 허용하며, 부산/서울/경기 보호 지역은 거부한다.
 */
export function validateIncheonRollbackManifest(manifest: {
  runId: string;
  lawdCd: string;
  insertedNaturalKeys: readonly string[];
}): { ok: boolean; reason?: string } {
  if (!manifest.runId || manifest.runId.trim().length < 6) {
    return { ok: false, reason: 'INVALID_RUN_ID' };
  }
  const allowed = new Set<string>([
    ...INCHEON_ALL_11_DISTRICTS,
    ...INCHEON_LEGACY_PRE_202607_CODES,
  ]);
  if (!allowed.has(manifest.lawdCd)) {
    return { ok: false, reason: `PROTECTED_OR_OUT_OF_INCHEON_DISTRICT:${manifest.lawdCd}` };
  }
  if (manifest.insertedNaturalKeys.length === 0) {
    return { ok: false, reason: 'EMPTY_INSERTED_KEYS' };
  }
  return { ok: true };
}
