// INCHEON_MASTER_SEED_LOGIC_V1 — 인천 ApartmentMaster seed의 순수 판정(DB·네트워크 없음).
//
// 새 마스터 시스템이 아니다. 경기 seed(gyeonggi-master-seed-logic.ts)와 서울 seed의 계약을 그대로 따르고
// 지역 하드코딩(경기 첫 8구·'경기' 주소·registry 시군구)만 인천 인자로 바꿨다.
//
// 계약:
//   - canonical identity = aptSeq. 이름·지번·좌표로 합치거나 만들지 않는다. aptSeq 접두사를 고치지 않는다.
//   - 2026-07 개편: MOLIT는 과거 이력까지 신코드 셀로 돌려주지만 aptSeq 접두사는 구코드(28110·28140·28260)로 남는다.
//     그래서 master.sggCd = 거래가 조회된 현행 코드, aptSeq = 원천 그대로(접두사 ≠ sggCd 가능)다.
//     접두사가 구코드면 **그 구코드의 승계 구에서 조회된 경우만** 정상으로 본다. 그 밖은 REVIEW.
//   - 같은 aptSeq가 서로 다른 현행 구 셀에서 나오면 어느 쪽이 맞는지 추정하지 않고 REVIEW.
//   - 최근 24개월 매매가 있는 단지(Tier A)만 seed. 그 밖은 서울·경기와 같은 정책으로 만들지 않는다.
//   - 좌표: Kakao 주소 검색 정방향 필지 단일 일치 + 역지오코딩 필지 일치(VERIFIED)만 저장. 그 밖은 null + 상태 기록.
//   - create-only. update/upsert/delete 경로가 없다. 이 모듈은 운영 DB에 쓰지 않는다.

import { createHash } from 'crypto';
import {
  classifyIdentity,
  normalizeName,
  type SeedCandidate,
} from '../seoul-master-seed-plan-logic';
import { parseJibun } from '../seed-seoul-apartment-master-logic';
import {
  INCHEON_ALL_11_DISTRICTS,
  INCHEON_DISTRICT_NAMES,
  INCHEON_LEGACY_PRE_202607_CODES,
} from '../../src/lib/region/incheon-ic1-readiness';
import type { CoordinateStatus, KakaoLotAddress, LotTarget } from './gyeonggi-master-seed-logic';

export { tierAWindowStart } from './gyeonggi-master-seed-logic';

/** ApartmentMaster.sido는 registry 축약 표기를 쓴다(부산·서울·경기와 같은 규칙). */
export const INCHEON_SIDO_SHORT = '인천';

const CURRENT_SET: ReadonlySet<string> = new Set(INCHEON_ALL_11_DISTRICTS);
const LEGACY_SET: ReadonlySet<string> = new Set(INCHEON_LEGACY_PRE_202607_CODES);

/** 구코드 aptSeq 접두사 → 그 단지가 속할 수 있는 현행 구(2026-07 개편 승계). */
export const INCHEON_LEGACY_APTSEQ_SUCCESSORS: Readonly<Record<string, readonly string[]>> = {
  '28110': ['28125', '28155'],
  '28140': ['28125'],
  '28260': ['28275', '28290'],
};

/** aptSeq 접두사가 이 현행 구 셀에서 나와도 되는가. 같거나, 구코드이고 승계 구일 때만 true. */
export function aptSeqPrefixCompatible(prefix: string, lawdCd: string): boolean {
  if (prefix === lawdCd) return CURRENT_SET.has(lawdCd);
  return (INCHEON_LEGACY_APTSEQ_SUCCESSORS[prefix] ?? []).includes(lawdCd);
}

/**
 * aptSeq 접두사로 공개 게이트를 판정하는 소비자(상세·검증·비교·리포트)가 쓸 현행 구 목록.
 * 구코드면 승계 구 전부, 현행 코드면 자기 자신, 인천이 아니면 빈 배열.
 * 공개를 열 때 `isPublicRegionAllowed(aptSeq.slice(0, 5))`를 이 목록으로 바꿔야 구코드 접두사 단지가 막히지 않는다.
 */
export function incheonGateLawdCdsForAptSeqPrefix(prefix: string): string[] {
  if (CURRENT_SET.has(prefix)) return [prefix];
  return [...(INCHEON_LEGACY_APTSEQ_SUCCESSORS[prefix] ?? [])];
}

/** Kakao/표시용 시군구 이름. Kakao는 이미 신설구 명칭(제물포구·영종구·검단구)을 돌려준다(2026-12-12 실측). */
export function incheonSigungu(lawdCd: string): string | null {
  return CURRENT_SET.has(lawdCd) ? INCHEON_DISTRICT_NAMES[lawdCd] ?? null : null;
}

// ───────────────────────── identity 판정 ─────────────────────────

export type IncheonSeedStatus = 'READY' | 'REVIEW' | 'EXISTING_SKIPPED' | 'HISTORICAL_EXCLUDED' | 'OUT_OF_TARGET';

export interface IncheonSeedRow {
  aptSeq: string;
  /** 거래가 조회된 현행 구 코드(= master.sggCd). */
  district: string;
  /** aptSeq 앞 5자리(구코드일 수 있음). */
  aptSeqPrefix: string;
  sigungu: string;
  name: string;
  normalizedName: string;
  dong: string;
  umdCd: string;
  jibun: string;
  buildYear: number | null;
  tradeCount: number;
  latestDealDate: string;
  status: IncheonSeedStatus;
  reasons: string[];
  flags: string[];
}

function toRow(c: SeedCandidate, status: IncheonSeedStatus, reasons: string[], flags: string[] = []): IncheonSeedRow {
  return {
    aptSeq: c.aptSeq, district: c.lawdCd, aptSeqPrefix: c.aptSeq.slice(0, 5), sigungu: incheonSigungu(c.lawdCd) ?? '',
    name: c.name, normalizedName: normalizeName(c.name), dong: c.umdNm, umdCd: c.umdCd, jibun: c.jibun,
    buildYear: c.buildYear, tradeCount: c.tradeCount, latestDealDate: c.latestDealDate, status, reasons, flags,
  };
}

/** classifyIdentity는 aptSeq 접두사 = lawdCd를 요구한다. 승계 구에서 나온 구코드 접두사는 접두사 쪽으로 맞춰 비교한다. */
function forIdentityCheck(c: SeedCandidate): SeedCandidate {
  const prefix = c.aptSeq.slice(0, 5);
  if (!LEGACY_SET.has(prefix) || !aptSeqPrefixCompatible(prefix, c.lawdCd)) return c;
  return { ...c, lawdCd: prefix, sggCds: c.sggCds.map((s) => (s === c.lawdCd ? prefix : s)) };
}

/**
 * 구별 셀에서 모은 후보(같은 aptSeq가 여러 셀에 실릴 수 있음) → aptSeq당 1행.
 *  - 현행 11개 밖 구 셀이면 OUT_OF_TARGET(구코드 셀 포함 — 구코드로는 조회하지 않는다).
 *  - 같은 aptSeq가 서로 다른 구 셀에 나오면 REVIEW(CROSS_DISTRICT_CONFLICT).
 *  - aptSeq 접두사가 그 셀과 호환되지 않으면 REVIEW(APTSEQ_DISTRICT_MISMATCH).
 *  - 이미 master가 있으면 EXISTING_SKIPPED(비교·수정 없음). 최근 24개월 매매가 없으면 HISTORICAL_EXCLUDED.
 */
export function classifyIncheonCandidates(input: {
  entriesByAptSeq: ReadonlyMap<string, readonly SeedCandidate[]>;
  existingAptSeqs: ReadonlySet<string>;
  windowStart: string;
}): IncheonSeedRow[] {
  const out: IncheonSeedRow[] = [];
  for (const [aptSeq, list] of [...input.entriesByAptSeq.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const districts = new Set(list.map((e) => e.lawdCd));
    if (districts.size > 1) { out.push(toRow(list[0], 'REVIEW', ['CROSS_DISTRICT_CONFLICT'])); continue; }
    const c = list.length === 1 ? list[0] : list.reduce((a, b) => (b.latestDealDate > a.latestDealDate ? b : a));
    if (!CURRENT_SET.has(c.lawdCd)) { out.push(toRow(c, 'OUT_OF_TARGET', [`DISTRICT_${c.lawdCd}_NOT_CURRENT_INCHEON`])); continue; }
    if (!aptSeqPrefixCompatible(aptSeq.slice(0, 5), c.lawdCd)) { out.push(toRow(c, 'REVIEW', ['APTSEQ_DISTRICT_MISMATCH'])); continue; }
    const v = classifyIdentity(forIdentityCheck(c));
    if (v.verdict !== 'SEED_READY') { out.push(toRow(c, 'REVIEW', v.reasons, v.flags)); continue; }
    if (!/^\d{5}$/.test(c.umdCd)) { out.push(toRow(c, 'REVIEW', ['UMDCD_MALFORMED'], v.flags)); continue; }
    if (input.existingAptSeqs.has(aptSeq)) { out.push(toRow(c, 'EXISTING_SKIPPED', [], v.flags)); continue; }
    if (c.latestDealDate < input.windowStart) { out.push(toRow(c, 'HISTORICAL_EXCLUDED', ['NO_SALE_IN_24M_WINDOW'], v.flags)); continue; }
    out.push(toRow(c, 'READY', [], v.flags));
  }
  return out;
}

// ───────────────────────── 좌표(Kakao 주소 검색, 필지 일치) ─────────────────────────

const stripZeros = (s: string) => s.replace(/^0+/, '') || '0';
const normSub = (s: string) => { const v = stripZeros(s); return v === '0' ? '' : v; };

/** 정방향 검색어. 이름을 넣지 않는다 — 필지(시군구·법정동·지번)만. */
export function incheonAddressQuery(t: LotTarget): string {
  return `인천 ${t.sigungu} ${t.dong} ${t.jibun}`;
}

function sameLot(a: KakaoLotAddress, t: LotTarget): boolean {
  const lot = parseJibun(t.jibun);
  if (!lot) return false;
  return (a.region_1depth_name ?? '').startsWith('인천')
    && a.region_2depth_name === t.sigungu
    && a.region_3depth_name === t.dong
    && (a.mountain_yn === 'Y') === lot.mountain
    && stripZeros(a.main_address_no ?? '') === lot.main
    && normSub(a.sub_address_no ?? '') === lot.sub;
}

type ForwardDoc = { address_type?: string; x?: string; y?: string; address?: KakaoLotAddress | null };

/**
 * 정방향 판정. 필지가 모두 같은 지번 주소 결과가 정확히 하나일 때만 EXACT.
 * 결과가 전부 다른 시도·시군구면 CROSS_REGION(REVIEW 대상), 같은 시군구 안의 다른 필지면 FORWARD_NO_MATCH(좌표 없음).
 */
export function classifyIncheonForward(
  docs: readonly ForwardDoc[],
  t: LotTarget
): { status: CoordinateStatus | 'EXACT'; lat: number | null; lng: number | null } {
  if (!parseJibun(t.jibun)) return { status: 'JIBUN_UNPARSEABLE', lat: null, lng: null };
  const hits = docs.filter((d) => d.address_type === 'REGION_ADDR' && d.address && sameLot(d.address, t));
  if (hits.length > 1) return { status: 'AMBIGUOUS', lat: null, lng: null };
  if (hits.length === 1) {
    const lat = Number(hits[0].y);
    const lng = Number(hits[0].x);
    return Number.isFinite(lat) && Number.isFinite(lng)
      ? { status: 'EXACT', lat, lng }
      : { status: 'FORWARD_NO_MATCH', lat: null, lng: null };
  }
  const withAddr = docs.filter((d) => d.address);
  const cross = withAddr.length > 0 && withAddr.every((d) =>
    !(d.address!.region_1depth_name ?? '').startsWith('인천') || d.address!.region_2depth_name !== t.sigungu);
  return { status: cross ? 'CROSS_REGION' : 'FORWARD_NO_MATCH', lat: null, lng: null };
}

/** 역지오코딩 필지가 목표 필지와 같을 때만 VERIFIED. 이웃 필지·다른 시군구는 좌표를 버린다. */
export function verifyIncheonReverse(
  doc: { address?: KakaoLotAddress | null } | null,
  t: LotTarget
): 'VERIFIED' | 'REVERSE_MISMATCH' | 'REVERSE_NO_RESULT' {
  const a = doc?.address;
  if (!a || !a.main_address_no) return 'REVERSE_NO_RESULT';
  return sameLot(a, t) ? 'VERIFIED' : 'REVERSE_MISMATCH';
}

// ───────────────────────── create 데이터 · plan hash · 연결률 ─────────────────────────

/**
 * 현 ApartmentMaster schema의 seed 필드만. 좌표가 VERIFIED가 아니면 null + geocodeQuality 'failed'(확정 실패) 또는 null(미시도).
 * 어떤 값도 추정해서 채우지 않는다.
 */
export function incheonToCreateData(
  row: IncheonSeedRow,
  coord: { status: CoordinateStatus; lat: number | null; lng: number | null }
) {
  if (row.status !== 'READY') throw new Error(`NOT_READY:${row.aptSeq}`);
  if (!CURRENT_SET.has(row.district) || !aptSeqPrefixCompatible(row.aptSeqPrefix, row.district)) {
    throw new Error(`DISTRICT_GUARD:${row.aptSeq}`);
  }
  const terminal: ReadonlySet<CoordinateStatus> = new Set<CoordinateStatus>([
    'VERIFIED', 'FORWARD_NO_MATCH', 'CROSS_REGION', 'AMBIGUOUS', 'JIBUN_UNPARSEABLE', 'REVERSE_MISMATCH', 'REVERSE_NO_RESULT',
  ]);
  const verified = coord.status === 'VERIFIED' && coord.lat != null && coord.lng != null;
  return {
    aptSeq: row.aptSeq,
    name: row.name,
    normalizedName: row.normalizedName,
    sido: INCHEON_SIDO_SHORT,
    sigungu: row.sigungu,
    sggCd: row.district,
    umdName: row.dong,
    umdCd: row.umdCd,
    jibun: row.jibun,
    buildYear: row.buildYear,
    latitude: verified ? coord.lat : null,
    longitude: verified ? coord.lng : null,
    geocodeQuality: verified ? 'exact' : terminal.has(coord.status) ? 'failed' : null,
  };
}

/** dry-run이 계획한 create 데이터 전체의 해시. apply는 같은 해시일 때만 진행한다. */
export function incheonPlanHash(creates: readonly ReturnType<typeof incheonToCreateData>[]): string {
  const canon = [...creates].sort((a, b) => a.aptSeq.localeCompare(b.aptSeq)).map((c) => JSON.stringify(c));
  return createHash('sha256').update(canon.join('\n')).digest('hex');
}

export interface MasterLinkRate {
  tradeRows: number;
  linked: number;
  unlinkedNoAptSeq: number;
  unlinkedNoMaster: number;
  /** 0~1. 거래가 없으면 null(0으로 위장하지 않는다). */
  rate: number | null;
  unlinkedAptSeqs: string[];
}

/** 거래 행이 단지 마스터(aptSeq 일치)에 연결되는 비율. 이름으로 연결하지 않는다. */
export function computeMasterLinkRate(
  trades: readonly { aptSeq: string | null }[],
  masterAptSeqs: ReadonlySet<string>
): MasterLinkRate {
  let linked = 0;
  let noSeq = 0;
  let noMaster = 0;
  const missing = new Set<string>();
  for (const t of trades) {
    if (!t.aptSeq) noSeq++;
    else if (masterAptSeqs.has(t.aptSeq)) linked++;
    else { noMaster++; missing.add(t.aptSeq); }
  }
  return {
    tradeRows: trades.length, linked, unlinkedNoAptSeq: noSeq, unlinkedNoMaster: noMaster,
    rate: trades.length ? linked / trades.length : null, unlinkedAptSeqs: [...missing].sort(),
  };
}
