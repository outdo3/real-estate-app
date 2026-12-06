/**
 * GYEONGGI_EXPANSION_G2_APPLY_V1 — 경기도 Wave 1 (9개구) 및 기존 8개구 전월세 운영 적재 실행기.
 *
 * 안전 불변식:
 * 1. 승인된 지역/데이터셋만 허용:
 *    - Wave 1 9개구: Master(Create-Only) + Sale + Rent
 *    - 기존 경기 8개구: Rent(24개월) 전용 (Master/Sale 변경 금지)
 * 2. 전역 MOLIT 호출 상한: 누적 3,584회 초과 시 즉시 정지 (tmp/gyeonggi-g2-apply/quota-ledger.json)
 * 3. 체크포인트 기반 중단/재개 (tmp/gyeonggi-g2-apply/checkpoint.json)
 * 4. 현재 미완료 월(202612)은 SyncCoverageCell COMPLETE 금지 -> PARTIAL 유지
 * 5. 실행 단위 runId + 외과적 롤백 매니페스트 저장 (tmp/gyeonggi-g2-apply/manifests/<runId>.json)
 * 6. 좌표(null), Score V2(미생성), 학군(미생성), 공개 스위치(GYEONGGI_EXPANSION_LAWDCDS=[]) 유지
 */

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

// Load env from main repo if worktree has no .env
const MAIN_REPO_DIR = 'D:/anti2/aaa/real-estate-app';
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../.env.local'), quiet: true });
if (!process.env.DATABASE_URL || !process.env.DATA_GO_KR_API_KEY) {
  dotenv.config({ path: path.join(MAIN_REPO_DIR, '.env'), quiet: true });
  dotenv.config({ path: path.join(MAIN_REPO_DIR, '.env.local'), quiet: true });
}

import { PrismaClient } from '@prisma/client';
import { syncOneSaleCell } from '../src/lib/sync/sale-sync-core';
import { syncOneRentCell, type ReviewItem } from '../src/lib/sync/rent-sync-core';
import {
  generateYmRange,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  GYEONGGI_WAVE3_DISTRICTS,
  GYEONGGI_WAVE4_DISTRICTS,
} from '../src/lib/sync/gyeonggi-g2-plan';
import { getRegionByLawdCd } from '../src/lib/region/registry';
import { normalizeName } from './seoul-master-seed-plan-logic';

const WAVE_ARG = process.argv.find((a) => a.startsWith('--wave='))?.split('=')[1];
const IS_WAVE2 = WAVE_ARG === 'wave2';
const IS_WAVE2_BH = WAVE_ARG === 'wave2-bh';
const IS_WAVE3 = WAVE_ARG === 'wave3';
const IS_WAVE4 = WAVE_ARG === 'wave4';
const MAX_TOTAL_MOLIT_CALLS = IS_WAVE4 ? 2600 : IS_WAVE3 ? 2800 : IS_WAVE2_BH ? 2441 : IS_WAVE2 ? 3137 : 3584;
const CURRENT_INCOMPLETE_YM = '202612';
const STATE_DIR = path.resolve(
  __dirname,
  IS_WAVE4
    ? '../tmp/gyeonggi-g7-apply'
    : IS_WAVE3
      ? '../tmp/gyeonggi-g6-apply'
      : IS_WAVE2_BH
        ? '../tmp/gyeonggi-g5-bh-apply'
        : IS_WAVE2
          ? '../tmp/gyeonggi-g5-apply'
          : '../tmp/gyeonggi-g2-apply',
);
const CHECKPOINT_PATH = path.join(STATE_DIR, 'checkpoint.json');
const QUOTA_LEDGER_PATH = path.join(STATE_DIR, 'quota-ledger.json');
const MANIFESTS_DIR = path.join(STATE_DIR, 'manifests');

const WAVE1_SET = new Set<string>(
  IS_WAVE4
    ? GYEONGGI_WAVE4_DISTRICTS
    : IS_WAVE3
      ? GYEONGGI_WAVE3_DISTRICTS
      : IS_WAVE2_BH
        ? GYEONGGI_WAVE2_BH_DISTRICTS
        : IS_WAVE2
          ? GYEONGGI_WAVE2_DISTRICTS
          : GYEONGGI_WAVE1_DISTRICTS,
);
const G8_SET = new Set<string>(IS_WAVE2 || IS_WAVE2_BH || IS_WAVE3 || IS_WAVE4 ? [] : GYEONGGI_EXISTING_8_DISTRICTS);

interface QuotaLedger {
  maxTotalCalls: number;
  totalCallsUsed: number;
  runs: Array<{
    runId: string;
    mode: string;
    startedAt: string;
    completedAt?: string;
    callsUsed: number;
  }>;
}

interface CheckpointState {
  completedCells: Record<string, {
    status: string;
    inserted: number;
    updated: number;
    fetched: number;
    sourceTotalCount: number | null;
    runId: string;
    at: string;
  }>;
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    }
  } catch {
    // ignore corrupt read and use fallback
  }
  return fallback;
}

function writeJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(`${filePath}.tmp`, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(`${filePath}.tmp`, filePath);
}

function estimateMolitCallsFromFetch(fetchedCount: number): number {
  return Math.max(1, Math.ceil(fetchedCount / 1000));
}

function argVal(name: string): string | null {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

async function seedMastersCreateOnlyFromTrades(
  prisma: PrismaClient,
  lawdCd: string,
  dealYmd: string
): Promise<number> {
  if (!WAVE1_SET.has(lawdCd)) {
    throw new Error(`FORBIDDEN_MASTER_SEED_OUTSIDE_WAVE1:${lawdCd}`);
  }
  const trades = await prisma.apartmentTradeHistory.findMany({
    where: {
      lawdCd,
      dealYmd,
      aptSeq: { not: null },
    },
    select: {
      aptSeq: true,
      aptName: true,
      dong: true,
      jibun: true,
      buildYear: true,
    },
    distinct: ['aptSeq'],
  });

  if (trades.length === 0) return 0;

  const region = getRegionByLawdCd(lawdCd);
  const sigungu = region ? region.name : null;

  const data = trades
    .filter((t) => Boolean(t.aptSeq && t.aptName))
    .map((t) => ({
      aptSeq: t.aptSeq!,
      name: t.aptName,
      normalizedName: normalizeName(t.aptName),
      sido: '경기도',
      sigungu,
      sggCd: lawdCd,
      umdName: t.dong || null,
      jibun: t.jibun || null,
      buildYear: t.buildYear ?? null,
      latitude: null,
      longitude: null,
      geocodeQuality: null,
    }));

  if (data.length === 0) return 0;

  const res = await prisma.apartmentMaster.createMany({
    data,
    skipDuplicates: true,
  });
  return res.count;
}

async function ensureIncompleteMonthNotComplete(
  prisma: PrismaClient,
  dataset: 'SALE' | 'RENT',
  lawdCd: string,
  dealYmd: string
) {
  if (dealYmd !== CURRENT_INCOMPLETE_YM) return;
  await prisma.syncCoverageCell.updateMany({
    where: {
      dataset,
      lawdCd,
      dealYmd,
      status: 'COMPLETE',
    },
    data: {
      status: 'PARTIAL',
    },
  });
}

async function run() {
  const mode = argVal('mode') || 'pilot';
  const districtsArg = argVal('districts');
  const fromArg = argVal('from');
  const toArg = argVal('to');
  const rollbackPath = argVal('rollback');

  const prisma = new PrismaClient();

  if (IS_WAVE4 && !rollbackPath && (process.env.ALLOW_PROD_DB_WRITE !== '1' || process.env.G7_WAVE4_APPLY_APPROVED !== '1')) {
    throw new Error('BLOCKED_FOR_WAVE4_APPLY: ALLOW_PROD_DB_WRITE=1 및 G7_WAVE4_APPLY_APPROVED=1이 필요합니다.');
  }

  if (rollbackPath) {
    const manifest = JSON.parse(fs.readFileSync(rollbackPath, 'utf8'));
    if (!manifest.runId || !manifest.lawdCd || !WAVE1_SET.has(manifest.lawdCd)) {
      throw new Error(`ROLLBACK_GUARD_REJECTED:${manifest.lawdCd}`);
    }
    let deleted = 0;
    if (manifest.dataset === 'SALE' && Array.isArray(manifest.insertedIds) && manifest.insertedIds.length > 0) {
      const res = await prisma.apartmentTradeHistory.deleteMany({
        where: { id: { in: manifest.insertedIds }, lawdCd: manifest.lawdCd },
      });
      deleted = res.count;
    } else if (manifest.dataset === 'RENT' && Array.isArray(manifest.insertedIds) && manifest.insertedIds.length > 0) {
      const res = await prisma.apartmentRentHistory.deleteMany({
        where: { id: { in: manifest.insertedIds }, lawdCd: manifest.lawdCd },
      });
      deleted = res.count;
    }
    console.log(JSON.stringify({ rollback: true, runId: manifest.runId, deleted }, null, 2));
    await prisma.$disconnect();
    return;
  }

  const runId = `g2-${mode}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const ledger = readJson<QuotaLedger>(QUOTA_LEDGER_PATH, {
    maxTotalCalls: MAX_TOTAL_MOLIT_CALLS,
    totalCallsUsed: 0,
    runs: [],
  });
  const checkpoint = readJson<CheckpointState>(CHECKPOINT_PATH, {
    completedCells: {},
  });

  const runEntry = {
    runId,
    mode,
    startedAt: new Date().toISOString(),
    callsUsed: 0,
  };
  ledger.runs.push(runEntry);

  const logs: string[] = [];
  const log = (line: string) => {
    logs.push(line);
  };

  let consecutiveErrors = 0;
  let totalInserted = 0;
  let totalUpdated = 0;
  let totalMastersCreated = 0;
  let cellsProcessed = 0;
  let cellsSkippedCheckpoint = 0;
  let stoppedReason: string | null = null;

  const checkCallBudget = () => {
    if (ledger.totalCallsUsed >= MAX_TOTAL_MOLIT_CALLS) {
      stoppedReason = `GLOBAL_CALL_CAP_REACHED:${ledger.totalCallsUsed}/${MAX_TOTAL_MOLIT_CALLS}`;
      return false;
    }
    if (consecutiveErrors >= 5) {
      stoppedReason = `CONSECUTIVE_ERRORS:${consecutiveErrors}`;
      return false;
    }
    return true;
  };

  const processSaleCell = async (lawdCd: string, dealYmd: string, skipIfComplete = true) => {
    if (!WAVE1_SET.has(lawdCd)) {
      throw new Error(`FORBIDDEN_SALE_OUTSIDE_WAVE1:${lawdCd}`);
    }
    const key = `SALE:${lawdCd}:${dealYmd}`;
    const prevStatus = checkpoint.completedCells[key]?.status;
    if (skipIfComplete && dealYmd !== CURRENT_INCOMPLETE_YM && (prevStatus === 'COMPLETE' || prevStatus === 'EMPTY_VALID')) {
      cellsSkippedCheckpoint++;
      return;
    }
    if (!checkCallBudget()) return;

    const beforeMaxId = await prisma.apartmentTradeHistory.aggregate({
      where: { lawdCd, dealYmd },
      _max: { id: true },
    });
    const maxIdBefore = beforeMaxId._max.id ?? 0;

    const report = await syncOneSaleCell(lawdCd, dealYmd, 'apply', log);
    const estCalls = estimateMolitCallsFromFetch(report.fetched);
    ledger.totalCallsUsed += estCalls;
    runEntry.callsUsed += estCalls;

    await ensureIncompleteMonthNotComplete(prisma, 'SALE', lawdCd, dealYmd);

    if (report.status === 'COMPLETE' || report.status === 'EMPTY_VALID' || (dealYmd === CURRENT_INCOMPLETE_YM && report.status !== 'INVALID')) {
      consecutiveErrors = 0;
      const mastersAdded = await seedMastersCreateOnlyFromTrades(prisma, lawdCd, dealYmd);
      totalMastersCreated += mastersAdded;

      const insertedRows = await prisma.apartmentTradeHistory.findMany({
        where: { lawdCd, dealYmd, id: { gt: maxIdBefore } },
        select: { id: true },
      });

      if (insertedRows.length > 0) {
        writeJson(path.join(MANIFESTS_DIR, `${runId}-SALE-${lawdCd}-${dealYmd}.json`), {
          runId,
          dataset: 'SALE',
          lawdCd,
          dealYmd,
          insertedCount: insertedRows.length,
          insertedIds: insertedRows.map((r) => r.id),
        });
      }

      checkpoint.completedCells[key] = {
        status: dealYmd === CURRENT_INCOMPLETE_YM ? 'PARTIAL' : report.status,
        inserted: report.inserted,
        updated: report.updated,
        fetched: report.fetched,
        sourceTotalCount: report.sourceTotalCount,
        runId,
        at: new Date().toISOString(),
      };
      totalInserted += report.inserted;
      totalUpdated += report.updated;
      cellsProcessed++;
    } else {
      consecutiveErrors++;
      checkpoint.completedCells[key] = {
        status: report.status,
        inserted: report.inserted,
        updated: report.updated,
        fetched: report.fetched,
        sourceTotalCount: report.sourceTotalCount,
        runId,
        at: new Date().toISOString(),
      };
    }

    if (report.quotaReserveReached) {
      stoppedReason = 'MOLIT_QUOTA_RESERVE_REACHED';
    }
    writeJson(CHECKPOINT_PATH, checkpoint);
    writeJson(QUOTA_LEDGER_PATH, ledger);
  };

  const processRentCell = async (lawdCd: string, dealYmd: string, skipIfComplete = true) => {
    if (!WAVE1_SET.has(lawdCd) && !G8_SET.has(lawdCd)) {
      throw new Error(`FORBIDDEN_RENT_DISTRICT:${lawdCd}`);
    }
    const key = `RENT:${lawdCd}:${dealYmd}`;
    const prevStatus = checkpoint.completedCells[key]?.status;
    if (skipIfComplete && dealYmd !== CURRENT_INCOMPLETE_YM && (prevStatus === 'COMPLETE' || prevStatus === 'EMPTY_VALID')) {
      cellsSkippedCheckpoint++;
      return;
    }
    if (!checkCallBudget()) return;

    const beforeMaxId = await prisma.apartmentRentHistory.aggregate({
      where: { lawdCd, dealYmd },
      _max: { id: true },
    });
    const maxIdBefore = beforeMaxId._max.id ?? 0;

    const needsReview: ReviewItem[] = [];
    const report = await syncOneRentCell(lawdCd, dealYmd, 'apply', needsReview, log);
    const estCalls = estimateMolitCallsFromFetch(report.fetched);
    ledger.totalCallsUsed += estCalls;
    runEntry.callsUsed += estCalls;

    await ensureIncompleteMonthNotComplete(prisma, 'RENT', lawdCd, dealYmd);

    if (report.status === 'COMPLETE' || report.status === 'EMPTY_VALID' || (dealYmd === CURRENT_INCOMPLETE_YM && report.status !== 'INVALID')) {
      consecutiveErrors = 0;
      const insertedRows = await prisma.apartmentRentHistory.findMany({
        where: { lawdCd, dealYmd, id: { gt: maxIdBefore } },
        select: { id: true },
      });

      if (insertedRows.length > 0 && WAVE1_SET.has(lawdCd)) {
        writeJson(path.join(MANIFESTS_DIR, `${runId}-RENT-${lawdCd}-${dealYmd}.json`), {
          runId,
          dataset: 'RENT',
          lawdCd,
          dealYmd,
          insertedCount: insertedRows.length,
          insertedIds: insertedRows.map((r) => r.id),
        });
      }

      checkpoint.completedCells[key] = {
        status: dealYmd === CURRENT_INCOMPLETE_YM ? 'PARTIAL' : report.status,
        inserted: report.inserted,
        updated: 0,
        fetched: report.fetched,
        sourceTotalCount: report.sourceTotalCount,
        runId,
        at: new Date().toISOString(),
      };
      totalInserted += report.inserted;
      cellsProcessed++;
    } else {
      consecutiveErrors++;
      checkpoint.completedCells[key] = {
        status: report.status,
        inserted: report.inserted,
        updated: 0,
        fetched: report.fetched,
        sourceTotalCount: report.sourceTotalCount,
        runId,
        at: new Date().toISOString(),
      };
    }

    if (report.quotaReserveReached) {
      stoppedReason = 'MOLIT_QUOTA_RESERVE_REACHED';
    }
    writeJson(CHECKPOINT_PATH, checkpoint);
    writeJson(QUOTA_LEDGER_PATH, ledger);
  };

  if (mode === 'pilot') {
    const pilotDistricts = IS_WAVE4
      ? ['41500']
      : IS_WAVE3
        ? ['41220']
        : IS_WAVE2_BH
          ? ['41192', '41597']
          : [IS_WAVE2 ? GYEONGGI_WAVE2_DISTRICTS[0] : '41135'];
    const pilotMonths = ['202610', '202611', '202612'];
    for (const pilotDistrict of pilotDistricts) {
      for (const ym of pilotMonths) {
        if (stoppedReason) break;
        await processSaleCell(pilotDistrict, ym);
      }
      for (const ym of pilotMonths) {
        if (stoppedReason) break;
        await processRentCell(pilotDistrict, ym);
      }
      // Idempotency check on 202610 (re-run without checkpoint skip to prove 0 duplicate inserts!)
      if (!stoppedReason) {
        const beforeDupCount = await prisma.apartmentTradeHistory.count({ where: { lawdCd: pilotDistrict, dealYmd: '202610' } });
        await processSaleCell(pilotDistrict, '202610', false);
        const afterDupCount = await prisma.apartmentTradeHistory.count({ where: { lawdCd: pilotDistrict, dealYmd: '202610' } });
        console.log(JSON.stringify({ pilotDistrict, pilotIdempotencyCheck: { beforeDupCount, afterDupCount, zeroDuplicates: beforeDupCount === afterDupCount } }));
      }
    }
  } else if (mode === 'wave1-sale' || mode === 'wave2-sale' || mode === 'wave3-sale' || mode === 'wave4-sale') {
    const defaultDistricts = IS_WAVE4
      ? GYEONGGI_WAVE4_DISTRICTS
      : IS_WAVE3
        ? GYEONGGI_WAVE3_DISTRICTS
        : IS_WAVE2_BH
          ? GYEONGGI_WAVE2_BH_DISTRICTS
          : IS_WAVE2
            ? GYEONGGI_WAVE2_DISTRICTS
            : GYEONGGI_WAVE1_DISTRICTS;
    const districts = districtsArg ? districtsArg.split(',') : [...defaultDistricts];
    const months = generateYmRange(fromArg || '200601', toArg || '202612');
    for (const lawdCd of districts) {
      if (stoppedReason) break;
      for (const ym of months) {
        if (stoppedReason) break;
        await processSaleCell(lawdCd, ym);
      }
      console.log(`[${mode}] district=${lawdCd} done. totalCallsUsed=${ledger.totalCallsUsed}/${MAX_TOTAL_MOLIT_CALLS}, totalInserted=${totalInserted}, mastersCreated=${totalMastersCreated}`);
    }
  } else if (mode === 'wave1-rent' || mode === 'wave2-rent' || mode === 'wave3-rent' || mode === 'wave4-rent') {
    const defaultDistricts = IS_WAVE4
      ? GYEONGGI_WAVE4_DISTRICTS
      : IS_WAVE3
        ? GYEONGGI_WAVE3_DISTRICTS
        : IS_WAVE2_BH
          ? GYEONGGI_WAVE2_BH_DISTRICTS
          : IS_WAVE2
            ? GYEONGGI_WAVE2_DISTRICTS
            : GYEONGGI_WAVE1_DISTRICTS;
    const districts = districtsArg ? districtsArg.split(',') : [...defaultDistricts];
    const months = generateYmRange(fromArg || '202501', toArg || '202612');
    for (const lawdCd of districts) {
      if (stoppedReason) break;
      for (const ym of months) {
        if (stoppedReason) break;
        await processRentCell(lawdCd, ym);
      }
      console.log(`[${mode}] district=${lawdCd} done. totalCallsUsed=${ledger.totalCallsUsed}/${MAX_TOTAL_MOLIT_CALLS}, totalInserted=${totalInserted}`);
    }
  } else if (mode === 'gyeonggi8-rent') {
    const districts = districtsArg ? districtsArg.split(',') : [...GYEONGGI_EXISTING_8_DISTRICTS];
    const months = generateYmRange(fromArg || '202501', toArg || '202612');
    for (const lawdCd of districts) {
      if (stoppedReason) break;
      for (const ym of months) {
        if (stoppedReason) break;
        await processRentCell(lawdCd, ym);
      }
      console.log(`[gyeonggi8-rent] district=${lawdCd} done. totalCallsUsed=${ledger.totalCallsUsed}/${MAX_TOTAL_MOLIT_CALLS}, totalInserted=${totalInserted}`);
    }
  } else {
    throw new Error(`UNKNOWN_MODE:${mode}`);
  }

  runEntry.completedAt = new Date().toISOString();
  writeJson(QUOTA_LEDGER_PATH, ledger);

  console.log(
    JSON.stringify(
      {
        runId,
        mode,
        cellsProcessed,
        cellsSkippedCheckpoint,
        totalInserted,
        totalUpdated,
        totalMastersCreated,
        runCallsUsed: runEntry.callsUsed,
        cumulativeCallsUsed: ledger.totalCallsUsed,
        maxTotalCalls: MAX_TOTAL_MOLIT_CALLS,
        stoppedReason,
      },
      null,
      2
    )
  );

  await prisma.$disconnect();
}

run().catch((err) => {
  console.error('G2 apply failed:', err?.message || err);
  process.exit(1);
});
