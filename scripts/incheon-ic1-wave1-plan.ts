/**
 * INCHEON_WAVE1_PLAN_V1 — 실제 DB 커버리지와 당일 제공자 잔여량으로 Wave 1 남은 셀·일일 상한·배치 계획을 계산한다.
 * 읽기 전용 트랜잭션 SELECT만. MOLIT·Kakao 호출 0, 쓰기 0.
 *
 *   ALLOW_PROD_DB_READ=1 npx tsx scripts/incheon-ic1-wave1-plan.ts [--cron-done=true|false] [--cron-forecast-sale=1000] [--as-of=202612]
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
import { PrismaClient } from '@prisma/client';
import { assertProductionDbAccessAllowed } from './_prod-db-guard';
import { buildWave1Schedule, computeDailyBackfillBudget, computeWave1Remaining } from '../src/lib/sync/incheon-wave1-schedule';
import { INCHEON_WAVE1_STABLE_DISTRICTS } from '../src/lib/region/incheon-ic1-readiness';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];

async function main() {
  assertProductionDbAccessAllowed('DIAGNOSTIC', 'incheon-ic1-wave1-plan');
  const asOfYm = arg('as-of') ?? '202612';
  const cronDone = arg('cron-done') !== 'false';
  const prisma = new PrismaClient();
  try {
    const kstDate = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
    const { cells, ops, cronHistory } = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const cells = await tx.syncCoverageCell.findMany({
        where: { lawdCd: { in: [...INCHEON_WAVE1_STABLE_DISTRICTS] }, status: { in: ['COMPLETE', 'EMPTY_VALID'] } },
        select: { dataset: true, lawdCd: true, dealYmd: true },
      });
      const ops = await tx.dailyMolitOperationQuotaLedger.findMany({ where: { kstDate }, select: { operationKey: true, consumedCalls: true, providerReportedRemaining: true, providerReportedAt: true, providerResetConfirmed: true } });
      const cronHistory = await tx.dailyMolitOperationQuotaLedger.findMany({
        where: { operationKey: { in: ['APT_SALE', 'APT_RENT'] }, kstDate: { lt: kstDate } }, orderBy: { kstDate: 'desc' }, take: 6,
        select: { kstDate: true, operationKey: true, consumedCalls: true },
      });
      return { cells, ops, cronHistory };
    });
    const done = (ds: string) => new Set(cells.filter((c) => c.dataset === ds).map((c) => `${c.lawdCd}:${c.dealYmd}`));
    const remaining = computeWave1Remaining({ asOfYm, completed: { sale: done('SALE'), rent: done('RENT') } });
    const op = (k: string) => ops.find((o) => o.operationKey === k);
    const forecast = (k: string, v?: string) => (cronDone ? 0 : Number(v ?? (k === 'APT_SALE' ? 1_100 : 200)));
    const saleOp = op('APT_SALE');
    const rentOp = op('APT_RENT');
    const budget = (o: typeof saleOp, k: string, fc?: string) =>
      o?.providerReportedRemaining != null
        ? computeDailyBackfillBudget({ providerRemaining: o.providerReportedRemaining, remainingCronForecast: forecast(k, fc) })
        : { usable: 0, dailyCap: 0, reasons: ['PROVIDER_REMAINING_UNKNOWN'] };
    const sale = budget(saleOp, 'APT_SALE', arg('cron-forecast-sale'));
    const rent = budget(rentOp, 'APT_RENT');
    const plan = buildWave1Schedule({ remaining, dailyCapSale: sale.dailyCap, dailyCapRent: rent.dailyCap });
    const out = {
      mode: 'READ_ONLY_PLAN', kstDate, asOfYm, cronDone,
      completedWave1Cells: { sale: done('SALE').size, rent: done('RENT').size },
      remaining: { sale: remaining.sale.length, rent: remaining.rent.length },
      provider: { sale: saleOp?.providerReportedRemaining ?? null, saleAt: saleOp?.providerReportedAt ?? null, rent: rentOp?.providerReportedRemaining ?? null, note: '원장 값은 마지막 응답 기준 — 실행 직전 사전 점검이 다시 확인한다' },
      cronUsage: cronHistory.map((r) => `${r.kstDate} ${r.operationKey} ${r.consumedCalls}`),
      budget: { sale, rent }, totals: plan.totals,
      days: plan.days.map((d) => ({ day: `${d.dataset}-D${d.day}`, estCalls: d.estCalls, batches: d.batches.map((b) => `${b.id} ${b.label} ${b.fromYm}~${b.toYm} cells=${b.cells} calls≈${b.estCalls}`) })),
    };
    const dir = path.resolve(__dirname, '../tmp/incheon-ic1-apply');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wave1-plan.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
