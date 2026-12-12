/**
 * INCHEON_EXPANSION_IC3_APPLY_V1 — 인천 실데이터 적재 실행기.
 *
 * 기본은 계획 출력만 한다(DB 접속 0, API 호출 0). 실제 적재는 --apply와 승인 변수 2개가 모두 필요하다.
 *
 *   npx tsx scripts/incheon-ic1-apply.ts --wave=wave1 --mode=sale --lawd=28177 --from=202611 --to=202611
 *   (위 명령에 --apply 추가 + ALLOW_PROD_DB_WRITE=1, IC1_WAVE1_APPLY_APPROVED=1)
 *
 * 쿼터: 이 프로세스의 모든 MOLIT 요청은 중앙 DB 원장에서 BACKFILL 우선순위로 먼저 예약한다
 * (Cron 예약분 2,000 보호, 당일 제공자 리셋 미확인 시 거절). 운영 Vercel 환경변수는 건드리지 않는다.
 */

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { buildIncheonIc1Wave1Plan, buildIncheonIc1Wave2Plan, expandIncheonStageCells } from '../src/lib/sync/incheon-ic1-plan';
import { checkIncheonApplyGate, runIncheonBackfill, type IncheonDataset } from '../src/lib/sync/incheon-ic3-runner';
import { currentCalendarMonth } from '../src/lib/sync/shared';
import { assertProductionDbAccessAllowed } from './_prod-db-guard';

const MANIFESTS_DIR = path.resolve(__dirname, '../tmp/incheon-ic1-apply/manifests');
const DEFAULT_MAX_CALLS = 500;
const HARD_MAX_CALLS = 3000;

export interface IncheonApplyArgs {
  wave: 'wave1' | 'wave2';
  dataset: IncheonDataset;
  apply: boolean;
  retryReview: boolean;
  maxCalls: number;
  currentYm: string;
  cells: Array<{ lawdCd: string; dealYmd: string }>;
}

export function parseIncheonApplyArgs(argv: string[], now: Date = new Date()): IncheonApplyArgs {
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  const wave = get('wave');
  const mode = get('mode');
  if (wave !== 'wave1' && wave !== 'wave2') throw new Error('INVALID_WAVE: --wave=wave1 또는 --wave=wave2');
  if (mode !== 'sale' && mode !== 'rent') throw new Error('INVALID_MODE: --mode=sale 또는 --mode=rent');
  const maxCalls = get('max-calls') === undefined ? DEFAULT_MAX_CALLS : Number(get('max-calls'));
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > HARD_MAX_CALLS) {
    throw new Error(`INVALID_MAX_CALLS: 1~${HARD_MAX_CALLS}`);
  }

  // KST 달력 월.
  const currentYm = currentCalendarMonth(new Date(now.getTime() + 9 * 60 * 60 * 1000));
  const build = wave === 'wave1' ? buildIncheonIc1Wave1Plan : buildIncheonIc1Wave2Plan;
  const plan = build({ asOfYm: currentYm });
  const lawd = get('lawd');
  const from = get('from');
  const to = get('to');
  for (const ym of [from, to]) {
    if (ym !== undefined && !/^\d{6}$/.test(ym)) throw new Error('INVALID_MONTH: --from/--to는 YYYYMM');
  }
  const cells = expandIncheonStageCells(plan.stages[mode === 'sale' ? 0 : 1])
    .filter((c) => (!lawd || c.lawdCd === lawd) && (!from || c.dealYmd >= from) && (!to || c.dealYmd <= to))
    // 최신 월부터 — 중간에 멈춰도 최근 거래가 먼저 확보된다.
    .sort((a, b) => b.dealYmd.localeCompare(a.dealYmd) || a.lawdCd.localeCompare(b.lawdCd));
  if (cells.length === 0) throw new Error('EMPTY_SELECTION: 선택한 wave에 해당하는 셀이 없습니다');

  return {
    wave,
    dataset: mode === 'sale' ? 'SALE' : 'RENT',
    apply: argv.includes('--apply'),
    retryReview: argv.includes('--retry-review'),
    maxCalls,
    currentYm,
    cells,
  };
}

async function main() {
  const args = parseIncheonApplyArgs(process.argv.slice(2));
  const summary = { wave: args.wave, dataset: args.dataset, cells: args.cells.length, maxCalls: args.maxCalls, currentYm: args.currentYm };
  if (!args.apply) {
    console.log(JSON.stringify({ mode: 'PLAN_ONLY', ...summary, first: args.cells.slice(0, 5) }, null, 2));
    return;
  }

  // 승인 변수는 dotenv 로드 **전**에 본다 — .env 파일에 적힌 값으로는 승인되지 않는다.
  const gate = checkIncheonApplyGate({ apply: args.apply, wave: args.wave, env: { ...process.env } });
  if (!gate.ok) throw new Error(gate.reason);

  dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
  dotenv.config({ path: path.resolve(__dirname, '../.env.local'), override: true, quiet: true });
  assertProductionDbAccessAllowed('BACKFILL', 'incheon-ic1-apply');

  const { prisma } = await import('../src/lib/prisma');
  const { syncOneSaleCell } = await import('../src/lib/sync/sale-sync-core');
  const { syncOneRentCell } = await import('../src/lib/sync/rent-sync-core');
  const { recordCoverageCells } = await import('../src/lib/sync-coverage');
  const { PrismaDistributedLockStore, PrismaMolitQuotaStore, PrismaSyncTaskQueue } = await import('../src/lib/sync/national-prisma-stores');
  const { MolitCentralQuotaBridge, setProcessMolitQuotaBridge } = await import('../src/lib/sync/molit-central-quota-bridge');

  const quotaStore = new PrismaMolitQuotaStore(prisma);
  const bridge = new MolitCentralQuotaBridge(quotaStore, () => 'CENTRAL_RESERVE', {
    priorityOverride: 'BACKFILL',
    requireProviderResetForBackfill: true,
    maxRequests: args.maxCalls,
  });
  setProcessMolitQuotaBridge(bridge);

  const { kstDateOf } = await import('../src/lib/sync/molit-quota-guard');
  const { fetchSaleRegionMonth } = await import('./sale-molit-fetch');
  const { fetchRentRegionMonth } = await import('./rent-trade-history/rent-molit-fetch');
  const operationKey = args.dataset === 'SALE' ? 'APT_SALE' : 'APT_RENT';
  const lockStore = new PrismaDistributedLockStore(prisma);
  const queue = new PrismaSyncTaskQueue(prisma, lockStore, quotaStore);
  const runId = `ic3-${args.wave}-${args.dataset.toLowerCase()}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const log = (line: string) => console.log(line);

  try {
    const result = await runIncheonBackfill(
      { dataset: args.dataset, cells: args.cells, currentYm: args.currentYm, runId, retryReview: args.retryReview },
      {
        quota: {
          snapshot: () => quotaStore.readOperationSnapshot(kstDateOf(Date.now()), operationKey),
          // 옹진군(28720)의 이번 달은 빈 응답이라 데이터를 만지지 않고 헤더만 새로 받는다.
          refresh: async () => {
            const ym = args.currentYm;
            if (args.dataset === 'SALE') await fetchSaleRegionMonth('28720', ym);
            else await fetchRentRegionMonth('28720', ym);
          },
          plannedCalls: args.maxCalls,
        },
        lockStore,
        checkpoints: {
          get: (taskKey) => prisma.syncTaskQueue.findUnique({ where: { taskKey }, select: { status: true, retryCount: true, maxRetries: true } }),
          enqueue: (i) => queue.enqueue(i),
          completeWithFencing: (p) => queue.completeWithFencing(p),
          failWithBackoff: (p) => queue.failWithBackoff(p),
        },
        syncCell: (lawdCd, dealYmd, ctx) =>
          args.dataset === 'SALE'
            ? syncOneSaleCell(lawdCd, dealYmd, 'apply', log, { beforeWrite: ctx.beforeWrite })
            : syncOneRentCell(lawdCd, dealYmd, 'apply', [], log, { beforeWrite: ctx.beforeWrite }),
        recordCoverage: recordCoverageCells,
        quotaRefusal: () => bridge.lastRefusal,
        now: () => Date.now(),
        log,
      }
    );
    fs.mkdirSync(MANIFESTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(MANIFESTS_DIR, `${runId}.json`),
      JSON.stringify({ ...summary, startedAt, completedAt: new Date().toISOString(), httpRequests: bridge.requestCount, ...result }, null, 2),
      'utf8'
    );
    console.log(JSON.stringify({ runId, stopReason: result.stopReason, processed: result.processed.length, httpRequests: bridge.requestCount, coverageRecorded: result.coverageRecorded, quotaHealth: result.quotaHealth }));
    if (result.stopReason) process.exitCode = 2;
  } finally {
    setProcessMolitQuotaBridge(null);
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
