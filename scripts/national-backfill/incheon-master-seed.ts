/**
 * INCHEON_MASTER_SEED_PLAN_V1 — 인천 ApartmentMaster seed **계획(dry-run) 전용**. 운영 DB에 쓰지 않는다. apply 경로 없음.
 *
 * 원천: 지정한 셀의 MOLIT 원본 페이지(셀당 1회 이상, --max-molit 상한). 거래 행은 DB에서 읽기만 한다.
 * 좌표: --geocode=N 이 0보다 클 때만 Kakao 정방향+역지오코딩(후보당 최대 2회, N 상한). 기본 0 — 호출 없음.
 *
 *   ALLOW_PROD_DB_READ=1 npx tsx scripts/national-backfill/incheon-master-seed.ts --cells=28177:202611 [--geocode=5] [--max-molit=12] [--as-of=202612]
 *
 * 결과는 tmp/incheon-master-seed/plan-<시각>.json 에 저장한다(계획 해시·상태 분포·연결률).
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../../.env.local'), override: true, quiet: true });
delete process.env.MOLIT_QUOTA_BRIDGE_MODE; // 로컬 읽기 전용 조사 — 중앙 원장에 쓰지 않는다

import { PrismaClient } from '@prisma/client';
import { createMolitXmlParser } from '../../src/lib/api-molit';
import { aggregateCandidates, type SeedCandidate } from '../seoul-master-seed-plan-logic';
import { assertProductionDbAccessAllowed } from '../_prod-db-guard';
import { realReverseGeocode, realSearchAddress } from '../seed-seoul-apartment-master';
import {
  classifyIncheonCandidates,
  classifyIncheonForward,
  computeMasterLinkRate,
  incheonAddressQuery,
  incheonPlanHash,
  incheonToCreateData,
  tierAWindowStart,
  verifyIncheonReverse,
  type IncheonSeedRow,
} from './incheon-master-seed-logic';
import { INCHEON_ALL_11_DISTRICTS } from '../../src/lib/region/incheon-ic1-readiness';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const tally = (xs: string[]) => Object.fromEntries(Object.entries(xs.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {})));

async function fetchRawCell(lawdCd: string, ym: string, budget: { left: number }): Promise<Record<string, unknown>[]> {
  const key = encodeURIComponent(decodeURIComponent(String(process.env.DATA_GO_KR_API_KEY ?? '').trim().replace(/['"]/g, '')));
  const out: Record<string, unknown>[] = [];
  for (let page = 1; page <= 20; page++) {
    if (budget.left <= 0) throw new Error('MOLIT_CALL_CAP_REACHED');
    budget.left--;
    const url = `http://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev?serviceKey=${key}&LAWD_CD=${lawdCd}&DEAL_YMD=${ym}&pageNo=${page}&numOfRows=1000`;
    const body = createMolitXmlParser().parse(await (await fetch(url, { signal: AbortSignal.timeout(20000) })).text());
    const total = Number(body?.response?.body?.totalCount);
    if (!Number.isFinite(total)) throw new Error(`MOLIT_BAD_RESPONSE:${lawdCd}:${ym}`);
    const raw = body.response.body.items?.item;
    out.push(...(raw ? (Array.isArray(raw) ? raw : [raw]) : []));
    if (out.length >= total) return out;
  }
  throw new Error(`MOLIT_PAGE_LIMIT:${lawdCd}:${ym}`);
}

async function main() {
  assertProductionDbAccessAllowed('DIAGNOSTIC', 'incheon-master-seed(plan)');
  const cells = (arg('cells') ?? '').split(',').filter(Boolean).map((c) => c.split(':') as [string, string]);
  if (!cells.length || cells.some(([l, y]) => !(INCHEON_ALL_11_DISTRICTS as readonly string[]).includes(l) || !/^\d{6}$/.test(y))) {
    throw new Error('INVALID_CELLS: --cells=28177:202611[,...] (현행 인천 11개 코드만)');
  }
  const geocodeCap = Math.min(Number(arg('geocode') ?? 0), 30);
  const molit = { left: Number(arg('max-molit') ?? 12) };
  const asOfYm = arg('as-of') ?? '202612';
  const prisma = new PrismaClient();
  try {
    const entries = new Map<string, SeedCandidate[]>();
    const tradeRows: { aptSeq: string | null }[] = [];
    for (const [lawdCd, ym] of cells) {
      const raw = await fetchRawCell(lawdCd, ym, molit);
      for (const c of aggregateCandidates(lawdCd, raw.map((item) => ({ item, source: 'SALE' as const }))).candidates) {
        (entries.get(c.aptSeq) ?? entries.set(c.aptSeq, []).get(c.aptSeq)!).push(c);
      }
      const db = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return tx.$queryRawUnsafe<{ apt_seq: string | null }[]>('select apt_seq from apartment_trade_histories where lawd_cd = $1 and deal_ymd = $2', lawdCd, ym);
      });
      tradeRows.push(...db.map((r) => ({ aptSeq: r.apt_seq })));
    }
    const existing = new Set(
      (await prisma.apartmentMaster.findMany({ where: { aptSeq: { in: [...entries.keys()] } }, select: { aptSeq: true } })).flatMap((m) => (m.aptSeq ? [m.aptSeq] : []))
    );
    const rows = classifyIncheonCandidates({ entriesByAptSeq: entries, existingAptSeqs: existing, windowStart: tierAWindowStart(asOfYm) });

    // 좌표(선택): READY 중 앞에서부터 geocodeCap건만.
    const coords = new Map<string, { status: string; lat: number | null; lng: number | null }>();
    let kakaoCalls = 0;
    for (const r of rows.filter((x) => x.status === 'READY').slice(0, geocodeCap)) {
      const t = { sigungu: r.sigungu, dong: r.dong, jibun: r.jibun };
      kakaoCalls++;
      const f = await realSearchAddress(incheonAddressQuery(t));
      if (f.kind !== 'OK') { coords.set(r.aptSeq, { status: f.kind, lat: null, lng: null }); if (f.kind === 'RATE_LIMITED') break; continue; }
      const fw = classifyIncheonForward(f.docs as never, t);
      if (fw.status !== 'EXACT') { coords.set(r.aptSeq, { status: fw.status, lat: null, lng: null }); continue; }
      kakaoCalls++;
      const rev = await realReverseGeocode(fw.lat!, fw.lng!);
      coords.set(r.aptSeq, rev.kind !== 'OK'
        ? { status: rev.kind, lat: null, lng: null }
        : { status: verifyIncheonReverse(rev.doc as never, t), lat: fw.lat, lng: fw.lng });
    }
    const coordOf = (r: IncheonSeedRow) => (coords.get(r.aptSeq) ?? { status: 'NOT_ATTEMPTED', lat: null, lng: null }) as Parameters<typeof incheonToCreateData>[1];
    const creates = rows.filter((r) => r.status === 'READY').map((r) => incheonToCreateData(r, coordOf(r)));
    const projected = new Set([...existing, ...creates.map((c) => c.aptSeq)]);
    const report = {
      mode: 'PLAN_ONLY', dbWrites: 0, cells: cells.map((c) => c.join(':')), molitCalls: Number(arg('max-molit') ?? 12) - molit.left, kakaoCalls,
      candidates: rows.length, status: tally(rows.map((r) => r.status)), reasons: tally(rows.flatMap((r) => r.reasons)), flags: tally(rows.flatMap((r) => r.flags)),
      coordinate: tally(creates.map((c) => (c.geocodeQuality ?? 'not_attempted'))),
      planHash: incheonPlanHash(creates), creates: creates.length,
      linkRateNow: computeMasterLinkRate(tradeRows, existing), linkRateIfApplied: computeMasterLinkRate(tradeRows, projected),
    };
    const dir = path.resolve(__dirname, '../../tmp/incheon-master-seed');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `plan-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...report, rows }, null, 2));
    console.log(JSON.stringify({ ...report, linkRateNow: { ...report.linkRateNow, unlinkedAptSeqs: undefined }, linkRateIfApplied: { ...report.linkRateIfApplied, unlinkedAptSeqs: undefined }, file: path.basename(file) }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
