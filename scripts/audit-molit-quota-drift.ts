/**
 * MOLIT_QUOTA_DRIFT_AUDIT_V1 — 중앙 원장과 제공자 잔여량(x-ratelimit-remaining)의 불일치 보고.
 * 읽기 전용 트랜잭션 SELECT만 한다. MOLIT 호출 0, 쓰기 0.
 *
 *   ALLOW_PROD_DB_READ=1 npx tsx scripts/audit-molit-quota-drift.ts [--days=7]
 */
import * as dotenv from 'dotenv';
import * as path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
import { PrismaClient } from '@prisma/client';
import { assertProductionDbAccessAllowed } from './_prod-db-guard';
import { assessMolitQuotaHealth } from '../src/lib/sync/molit-quota-drift';

async function main() {
  assertProductionDbAccessAllowed('DIAGNOSTIC', 'audit-molit-quota-drift');
  const days = Number(process.argv.find((a) => a.startsWith('--days='))?.split('=')[1] ?? 7);
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      return tx.dailyMolitOperationQuotaLedger.findMany({
        where: { kstDate: { gte: new Date(Date.now() + 9 * 3600_000 - days * 86_400_000).toISOString().slice(0, 10) } },
        orderBy: [{ kstDate: 'asc' }, { operationKey: 'asc' }],
      });
    });
    for (const r of rows) {
      const h = assessMolitQuotaHealth({
        snapshot: {
          kstDate: r.kstDate, operationKey: r.operationKey, dailyLimit: r.dailyLimit, cronReserve: r.cronReserve,
          reservedCalls: r.reservedCalls, consumedCalls: r.consumedCalls, uncertainCalls: r.uncertainCalls,
          providerRemaining: r.providerReportedRemaining, providerReportedAtMs: r.providerReportedAt?.getTime() ?? null,
          providerResetConfirmed: r.providerResetConfirmed,
        },
        nowMs: Date.now(),
        plannedCalls: 5,
        maxProviderAgeMs: Number.MAX_SAFE_INTEGER, // 과거 날짜는 신선도를 따지지 않는다
      });
      console.log(`${r.kstDate} ${r.operationKey.padEnd(15)} consumed=${r.consumedCalls} providerRem=${r.providerReportedRemaining ?? 'n/a'} offLedger=${h.offLedgerCalls ?? 'n/a'}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
