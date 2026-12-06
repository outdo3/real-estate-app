/**
 * NATIONAL_SYNC_REGION_REGISTRY_V1 — 전국 공통 수집 지역 레지스트리.
 *
 * 원칙:
 * 1. 서비스 공개 상태(`publicEnabled`)와 자동 수집 상태(`autoSyncEnabled`)를 엄격히 분리한다.
 * 2. 기존 부산(16)·서울(25)·경기(47) 총 88개 수집 단위와 개편 이력(화성시 41590, 인천 2026-07 개편 등)을
 *    단일 공통 모델로 관리한다.
 * 3. 신규 지역(예: 인천 2군 9구)은 레지스트리 등록만으로 동일한 중앙 스케줄러/락/쿼터 엔진을 재사용할 수 있다.
 */

import { REGION_NODES, REGION_SIDOS } from '../region/registry';
import {
  GYEONGGI_WAVE1_LAWDCDS,
  GYEONGGI_WAVE2_LAWDCDS,
  GYEONGGI_WAVE3_LAWDCDS,
  GYEONGGI_WAVE4_LAWDCDS,
  isPublicRegionAllowed,
} from '../region/enablement';
import { GYEONGGI_SALE_SYNC_LAWDCDS } from './sale-sync-scope';

export interface RegionReorgHistory {
  effectiveYm: string;
  legacyCodes: readonly string[];
  note: string;
}

export interface RegionSyncErrorState {
  status: 'OK' | 'RETRYING' | 'FAILED';
  retryCount: number;
  lastError: string | null;
  nextRetryAt: string | null;
}

export interface NationalSyncRegionEntry {
  sidoCode: string;
  sidoName: string;
  lawdCd: string;
  name: string;
  fullName: string;
  reorgHistory: RegionReorgHistory | null;
  collectSale: boolean;
  collectRent: boolean;
  /** 서비스 공개 여부 (enablement.ts 기준, 수집 허용과 분리). */
  publicEnabled: boolean;
  /** 중앙 스케줄러 자동 갱신 허용 여부. */
  autoSyncEnabled: boolean;
  /** 현재 vercel.json에 개별 Cron이 등록되어 있는지 여부 (Wave 3/4는 false). */
  cronRegistered: boolean;
  lastSuccessAt: string | null;
  lastCollectedYm: string | null;
  errorState: RegionSyncErrorState;
}

const WAVE3_SET = new Set<string>(GYEONGGI_WAVE3_LAWDCDS);
const WAVE4_SET = new Set<string>(GYEONGGI_WAVE4_LAWDCDS);
const WAVE1_SET = new Set<string>(GYEONGGI_WAVE1_LAWDCDS);
const WAVE2_SET = new Set<string>(GYEONGGI_WAVE2_LAWDCDS);
const GG8_SET = new Set<string>(GYEONGGI_SALE_SYNC_LAWDCDS);

function getReorgHistoryForLawdCd(lawdCd: string): RegionReorgHistory | null {
  if (lawdCd.startsWith('4159') && lawdCd !== '41590') {
    return {
      effectiveYm: '202601',
      legacyCodes: ['41590'],
      note: '화성시 일반구(만세·효행·병점·동탄) 분구: 과거 41590-* aptSeq 호환 유지',
    };
  }
  return null;
}

/**
 * 현재 승인된 전국 88개 MOLIT leaf 수집 단위(부산 16 + 서울 25 + 경기 47)의 공통 레지스트리를 생성한다.
 * 추가로 인천 등 신규 지역 엔트리를 병합할 수 있다(공개/자동수집 기본값 false).
 */
export function buildNationalSyncRegistry(
  extraEntries: readonly NationalSyncRegionEntry[] = []
): NationalSyncRegionEntry[] {
  const sidoNameByCode = new Map(REGION_SIDOS.map((s) => [s.code, s.name]));
  const entries: NationalSyncRegionEntry[] = [];

  for (const node of REGION_NODES) {
    if (!node.isMolitLeaf) continue;

    const isBusan = node.sidoCode === '26';
    const isSeoul = node.sidoCode === '11';
    const isWave3Or4 = WAVE3_SET.has(node.lawdCd) || WAVE4_SET.has(node.lawdCd);
    const isCronRegistered =
      isBusan ||
      isSeoul ||
      GG8_SET.has(node.lawdCd) ||
      WAVE1_SET.has(node.lawdCd) ||
      WAVE2_SET.has(node.lawdCd);

    entries.push({
      sidoCode: node.sidoCode,
      sidoName: sidoNameByCode.get(node.sidoCode) ?? node.sidoCode,
      lawdCd: node.lawdCd,
      name: node.name,
      fullName: node.fullName,
      reorgHistory: getReorgHistoryForLawdCd(node.lawdCd),
      collectSale: true,
      collectRent: true,
      publicEnabled: isPublicRegionAllowed(node.lawdCd, 'app'),
      autoSyncEnabled: isCronRegistered || isWave3Or4,
      cronRegistered: isCronRegistered,
      lastSuccessAt: null,
      lastCollectedYm: null,
      errorState: {
        status: 'OK',
        retryCount: 0,
        lastError: null,
        nextRetryAt: null,
      },
    });
  }

  const seen = new Set(entries.map((e) => e.lawdCd));
  for (const extra of extraEntries) {
    if (!seen.has(extra.lawdCd)) {
      seen.add(extra.lawdCd);
      entries.push(extra);
    }
  }

  return entries;
}

export function getAutoSyncTargets(registry: readonly NationalSyncRegionEntry[]): NationalSyncRegionEntry[] {
  return registry.filter((e) => e.autoSyncEnabled && (e.collectSale || e.collectRent));
}

export function getWave3And4SchedulerCandidates(
  registry: readonly NationalSyncRegionEntry[]
): NationalSyncRegionEntry[] {
  return registry.filter((e) => e.autoSyncEnabled && !e.cronRegistered);
}
