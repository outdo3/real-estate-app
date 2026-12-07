import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  LEGACY_CRON_EXECUTION_PATHS,
  NATIONAL_SYNC_WORKER_ENABLED,
  resolveBridgeSafeBackfillBudget,
  resolveNationalWorkerEnabled,
} from './national-cron-bridge';
import {
  PrismaDistributedLockStore,
  PrismaMolitQuotaStore,
  PrismaSyncTaskQueue,
  type PrismaClientLike,
} from './national-prisma-stores';
import {
  buildNationalSyncRegistry,
} from './national-region-registry';

/**
 * 격리된 트랜잭션 시뮬레이션 Prisma 목(운영 DB 무접촉).
 * 실제 PostgreSQL ON CONFLICT / WHERE fencingToken / 트랜잭션 경계와 동일한 계약을 검증한다.
 */
function createIsolatedMockPrisma(): PrismaClientLike {
  const locks = new Map<
    string,
    { id: number; lockKey: string; ownerId: string; fencingToken: number; acquiredAt: Date; expiresAt: Date; updatedAt: Date }
  >();
  const tasks = new Map<
    string,
    {
      id: number;
      taskKey: string;
      dataset: string;
      lawdCd: string;
      dealYmd: string;
      priority: string;
      status: string;
      retryCount: number;
      maxRetries: number;
      nextRetryAt: Date;
      lastError: string | null;
      lastPage: number;
      fetchedCount: number;
      insertedCount: number;
      updatedCount: number;
      lastFencingToken: number | null;
      claimedBy: string | null;
      completedAt: Date | null;
    }
  >();
  const ledgers = new Map<
    string,
    {
      id: number;
      kstDate: string;
      dailyLimit: number;
      cronReserve: number;
      reservedCalls: number;
      consumedCalls: number;
      uncertainCalls: number;
      cronCallsUsed: number;
      backfillCallsUsed: number;
      providerReportedRemaining: number | null;
      providerReportedAt: Date | null;
      providerResetConfirmed: boolean;
    }
  >();
  const opLedgers = new Map<
    string,
    {
      id: number;
      kstDate: string;
      operationKey: string;
      dailyLimit: number;
      cronReserve: number;
      reservedCalls: number;
      consumedCalls: number;
      uncertainCalls: number;
      providerReportedRemaining: number | null;
      providerReportedAt: Date | null;
      providerResetConfirmed: boolean;
    }
  >();
  const states = new Map<string, Record<string, unknown>>();
  let seq = 1;

  const client: unknown = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
    $executeRawUnsafe: async (sql: string, ...args: unknown[]) => {
      if (sql.includes('INSERT INTO "daily_molit_quota_ledgers"')) {
        const [kstDate, dailyLimit, cronReserve] = args as [string, number, number];
        if (!ledgers.has(kstDate)) {
          ledgers.set(kstDate, {
            id: seq++,
            kstDate,
            dailyLimit,
            cronReserve,
            reservedCalls: 0,
            consumedCalls: 0,
            uncertainCalls: 0,
            cronCallsUsed: 0,
            backfillCallsUsed: 0,
            providerReportedRemaining: null,
            providerReportedAt: null,
            providerResetConfirmed: false,
          });
        }
        return 1;
      }
      if (sql.includes('INSERT INTO "daily_molit_operation_quota_ledgers"')) {
        const [kstDate, operationKey, dailyLimit, cronReserve] = args as [string, string, number, number];
        const key = `${kstDate}:${operationKey}`;
        if (!opLedgers.has(key)) {
          opLedgers.set(key, {
            id: seq++,
            kstDate,
            operationKey,
            dailyLimit,
            cronReserve,
            reservedCalls: 0,
            consumedCalls: 0,
            uncertainCalls: 0,
            providerReportedRemaining: null,
            providerReportedAt: null,
            providerResetConfirmed: false,
          });
        }
        return 1;
      }
      if (sql.includes('UPDATE "daily_molit_operation_quota_ledgers"')) {
        const [kstDate, operationKey, calls] = args as [string, string, number];
        const row = opLedgers.get(`${kstDate}:${operationKey}`);
        if (row) row.reservedCalls = Math.max(0, row.reservedCalls - calls);
        return row ? 1 : 0;
      }
      return 0;
    },
    $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
      if (sql.includes('UPDATE "daily_molit_operation_quota_ledgers"')) {
        const [kstDate, operationKey, calls, requireReset, minRemainingAfter] = args as [
          string,
          string,
          number,
          boolean,
          number,
        ];
        const row = opLedgers.get(`${kstDate}:${operationKey}`);
        if (!row) return [];
        if (requireReset && !row.providerResetConfirmed) return [];
        const internalRemaining = Math.max(
          0,
          row.dailyLimit - (row.reservedCalls + row.consumedCalls + row.uncertainCalls)
        );
        const effective =
          row.providerReportedRemaining != null
            ? Math.min(internalRemaining, row.providerReportedRemaining)
            : internalRemaining;
        if (effective - calls < minRemainingAfter) return [];
        row.reservedCalls += calls;
        return [
          {
            daily_limit: row.dailyLimit,
            reserved_calls: row.reservedCalls,
            consumed_calls: row.consumedCalls,
            uncertain_calls: row.uncertainCalls,
            provider_reported_remaining: row.providerReportedRemaining,
          },
        ];
      }
      if (sql.includes('UPDATE "daily_molit_quota_ledgers"')) {
        const [kstDate, calls, priority, requireReset, minRemainingAfter] = args as [
          string,
          number,
          string,
          boolean,
          number,
        ];
        const row = ledgers.get(kstDate);
        if (!row) return [];
        if (requireReset && !row.providerResetConfirmed) return [];
        const internalRemaining = Math.max(
          0,
          row.dailyLimit - (row.reservedCalls + row.consumedCalls + row.uncertainCalls)
        );
        if (internalRemaining - calls < minRemainingAfter) return [];
        row.reservedCalls += calls;
        if (priority === 'CRON') row.cronCallsUsed += calls;
        else row.backfillCallsUsed += calls;
        return [
          {
            daily_limit: row.dailyLimit,
            cron_reserve: row.cronReserve,
            reserved_calls: row.reservedCalls,
            consumed_calls: row.consumedCalls,
            uncertain_calls: row.uncertainCalls,
            provider_reported_remaining: row.providerReportedRemaining,
          },
        ];
      }
      if (sql.includes('INSERT INTO "sync_distributed_locks"')) {
        const [lockKey, ownerId, now, expires] = args as [string, string, Date, Date];
        const existing = locks.get(lockKey);
        if (!existing) {
          const row = {
            id: seq++,
            lockKey,
            ownerId,
            fencingToken: 1,
            acquiredAt: now,
            expiresAt: expires,
            updatedAt: now,
          };
          locks.set(lockKey, row);
          return [
            {
              lock_key: row.lockKey,
              owner_id: row.ownerId,
              fencing_token: row.fencingToken,
              acquired_at: row.acquiredAt,
              expires_at: row.expiresAt,
            },
          ];
        }
        if (existing.expiresAt.getTime() <= now.getTime()) {
          existing.ownerId = ownerId;
          existing.fencingToken += 1;
          existing.acquiredAt = now;
          existing.expiresAt = expires;
          existing.updatedAt = now;
          return [
            {
              lock_key: existing.lockKey,
              owner_id: existing.ownerId,
              fencing_token: existing.fencingToken,
              acquired_at: existing.acquiredAt,
              expires_at: existing.expiresAt,
            },
          ];
        }
        return [];
      }
      return [];
    },
    syncDistributedLock: {
      findUnique: async ({ where }: { where: { lockKey: string } }) => locks.get(where.lockKey) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { lockKey: string; ownerId: string; fencingToken: number; expiresAt: { gt: Date } };
        data: { expiresAt: Date };
      }) => {
        const row = locks.get(where.lockKey);
        if (
          row &&
          row.ownerId === where.ownerId &&
          row.fencingToken === where.fencingToken &&
          row.expiresAt.getTime() > where.expiresAt.gt.getTime()
        ) {
          row.expiresAt = data.expiresAt;
          return { count: 1 };
        }
        return { count: 0 };
      },
      deleteMany: async ({ where }: { where: { lockKey: string; ownerId: string; fencingToken: number } }) => {
        const row = locks.get(where.lockKey);
        if (row && row.ownerId === where.ownerId && row.fencingToken === where.fencingToken) {
          locks.delete(where.lockKey);
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
    syncTaskQueue: {
      upsert: async ({ where, create }: { where: { taskKey: string }; create: Record<string, unknown> }) => {
        if (!tasks.has(where.taskKey)) {
          tasks.set(where.taskKey, {
            id: seq++,
            taskKey: create.taskKey as string,
            dataset: create.dataset as string,
            lawdCd: create.lawdCd as string,
            dealYmd: create.dealYmd as string,
            priority: (create.priority as string) ?? 'CRON',
            status: (create.status as string) ?? 'PENDING',
            retryCount: 0,
            maxRetries: (create.maxRetries as number) ?? 3,
            nextRetryAt: new Date(0),
            lastError: null,
            lastPage: 0,
            fetchedCount: 0,
            insertedCount: 0,
            updatedCount: 0,
            lastFencingToken: null,
            claimedBy: null,
            completedAt: null,
          });
        }
        return tasks.get(where.taskKey);
      },
      findUnique: async ({ where }: { where: { taskKey: string } }) => tasks.get(where.taskKey) ?? null,
      findMany: async () => Array.from(tasks.values()),
      update: async ({ where, data }: { where: { taskKey: string }; data: Record<string, unknown> }) => {
        const row = tasks.get(where.taskKey)!;
        Object.assign(row, data);
        return row;
      },
    },
    dailyMolitQuotaLedger: {
      upsert: async ({ where, create }: { where: { kstDate: string }; create: Record<string, unknown> }) => {
        if (!ledgers.has(where.kstDate)) {
          ledgers.set(where.kstDate, {
            id: seq++,
            kstDate: where.kstDate,
            dailyLimit: (create.dailyLimit as number) ?? 10000,
            cronReserve: (create.cronReserve as number) ?? 2000,
            reservedCalls: 0,
            consumedCalls: 0,
            uncertainCalls: 0,
            cronCallsUsed: 0,
            backfillCallsUsed: 0,
            providerReportedRemaining: null,
            providerReportedAt: null,
            providerResetConfirmed: false,
          });
        }
        return ledgers.get(where.kstDate);
      },
      findUnique: async ({ where }: { where: { kstDate: string } }) => ledgers.get(where.kstDate) ?? null,
      update: async ({ where, data }: { where: { kstDate: string }; data: Record<string, unknown> }) => {
        const row = ledgers.get(where.kstDate)!;
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in v) {
            (row as unknown as Record<string, number>)[k] += (v as { increment: number }).increment;
          } else if (v && typeof v === 'object' && 'decrement' in v) {
            (row as unknown as Record<string, number>)[k] -= (v as { decrement: number }).decrement;
          } else {
            (row as unknown as Record<string, unknown>)[k] = v;
          }
        }
        return row;
      },
    },
    dailyMolitOperationQuotaLedger: {
      findUnique: async ({
        where,
      }: {
        where: { daily_molit_op_quota_key: { kstDate: string; operationKey: string } };
      }) => opLedgers.get(`${where.daily_molit_op_quota_key.kstDate}:${where.daily_molit_op_quota_key.operationKey}`) ?? null,
      update: async ({
        where,
        data,
      }: {
        where: { daily_molit_op_quota_key: { kstDate: string; operationKey: string } };
        data: Record<string, unknown>;
      }) => {
        const key = `${where.daily_molit_op_quota_key.kstDate}:${where.daily_molit_op_quota_key.operationKey}`;
        const row = opLedgers.get(key)!;
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in v) {
            (row as unknown as Record<string, number>)[k] += (v as { increment: number }).increment;
          } else if (v && typeof v === 'object' && 'decrement' in v) {
            (row as unknown as Record<string, number>)[k] -= (v as { decrement: number }).decrement;
          } else {
            (row as unknown as Record<string, unknown>)[k] = v;
          }
        }
        return row;
      },
    },
    nationalSyncRegionState: {
      upsert: async ({ where, create, update }: { where: { lawdCd: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const cur = states.get(where.lawdCd) ?? { ...create };
        Object.assign(cur, update);
        states.set(where.lawdCd, cur);
        return cur;
      },
    },
  };

  return client as PrismaClientLike;
}

test('G8.1 10개 워커 동시 선점 경합: 동일 지역·월은 1개만 성공하고 9개는 차단된다', async () => {
  const prisma = createIsolatedMockPrisma();
  const lockStore = new PrismaDistributedLockStore(prisma);
  const nowMs = Date.UTC(2026, 11, 7, 1, 0, 0);

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      lockStore.acquire({
        lockKey: 'sync:SALE:41500:202612',
        ownerId: `worker-${idx}`,
        ttlMs: 30_000,
        nowMs,
      })
    )
  );

  const wins = results.filter((r) => r.ok);
  const losses = results.filter((r) => !r.ok);
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 9);
});

test('G8.1 락 만료 복구 및 이전 워커 지연 완료(STALE_FENCING_TOKEN) DB 트랜잭션 차단', async () => {
  const prisma = createIsolatedMockPrisma();
  const lockStore = new PrismaDistributedLockStore(prisma);
  const quotaStore = new PrismaMolitQuotaStore(prisma);
  const queue = new PrismaSyncTaskQueue(prisma, lockStore, quotaStore);
  const t0 = Date.UTC(2026, 11, 7, 1, 0, 0);

  await queue.enqueue({ dataset: 'SALE', lawdCd: '41250', dealYmd: '202612', priority: 'CRON' });
  const c1 = await queue.claimNextTask({ ownerId: 'worker-old', nowMs: t0, ttlMs: 5_000 });
  assert.equal(c1.ok, true);
  if (!c1.ok) return;

  // TTL 만료 후 worker-new가 새 fencingToken으로 선점
  const c2 = await lockStore.acquire({
    lockKey: c1.lockKey,
    ownerId: 'worker-new',
    ttlMs: 30_000,
    nowMs: t0 + 6_000,
  });
  assert.equal(c2.ok, true);
  if (!c2.ok) return;
  assert.ok(c2.lock.fencingToken > c1.fencingToken);

  // 뒤늦은 worker-old의 커밋은 STALE_FENCING_TOKEN으로 거부됨
  const lateCommit = await queue.completeWithFencing({
    taskKey: c1.taskKey,
    lockKey: c1.lockKey,
    ownerId: 'worker-old',
    fencingToken: c1.fencingToken,
    nowMs: t0 + 7_000,
    finalStatus: 'COMPLETE',
    checkpoint: { lastPage: 1, fetched: 10, inserted: 10, updated: 0 },
  });
  assert.equal(lateCommit.ok, false);
  if (!lateCommit.ok) assert.equal(lateCommit.reason, 'STALE_FENCING_TOKEN');

  // 정상 보유자 worker-new는 커밋 성공
  const validCommit = await queue.completeWithFencing({
    taskKey: c1.taskKey,
    lockKey: c1.lockKey,
    ownerId: 'worker-new',
    fencingToken: c2.lock.fencingToken,
    nowMs: t0 + 8_000,
    finalStatus: 'COMPLETE',
    checkpoint: { lastPage: 2, fetched: 20, inserted: 20, updated: 0 },
  });
  assert.equal(validCommit.ok, true);
});

test('G8.1 원자적 쿼터 예약, 불확실(TIMEOUT_UNCERTAIN) 미반환, 23개 Cron 보호 검증', async () => {
  const prisma = createIsolatedMockPrisma();
  const quotaStore = new PrismaMolitQuotaStore(prisma, 10_000, 2_000);
  const t0 = Date.UTC(2026, 11, 7, 1, 0, 0);

  // 8,000회 백필 예약 가능, 8,001회째는 2,000 Cron 예약 보호로 차단
  const r1 = await quotaStore.reserveAtomic({ priority: 'BACKFILL', calls: 8_000, nowMs: t0 });
  assert.equal(r1.ok, true);
  const r2 = await quotaStore.reserveAtomic({ priority: 'BACKFILL', calls: 1, nowMs: t0 });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.reason, 'QUOTA_RESERVE_PROTECTED');

  // 타임아웃 불확실 호출은 반환되지 않음(uncertainCalls 증가)
  if (r1.ok) {
    await quotaStore.finalizeCallOutcome({
      kstDate: r1.kstDate,
      calls: 5,
      outcome: 'TIMEOUT_UNCERTAIN',
      nowMs: t0 + 1000,
    });
  }
  // Cron 우선 예약은 2,000 보호 풀 내에서 정상 허용
  const cronRes = await quotaStore.reserveAtomic({ priority: 'CRON', calls: 100, nowMs: t0 + 2000 });
  assert.equal(cronRes.ok, true);

  // KST 리셋 미확인 시 백필 차단
  const bridgeBlocked = resolveBridgeSafeBackfillBudget({
    dailyLimit: 10_000,
    ledgerReserved: 0,
    ledgerConsumed: 0,
    ledgerUncertain: 0,
    providerReportedRemaining: 10_000,
    providerResetConfirmed: false,
  });
  assert.equal(bridgeBlocked.allowed, false);
  assert.equal(bridgeBlocked.reason, 'PROVIDER_RESET_UNCONFIRMED');

  // 기본 워커 비활성화 및 기존 23개 Cron 목록 정합성
  assert.equal(NATIONAL_SYNC_WORKER_ENABLED, false);
  assert.equal(resolveNationalWorkerEnabled({ NATIONAL_SYNC_WORKER_OPT_IN: '1' }), false);

  const vercelCrons = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../../vercel.json'), 'utf8')
  ).crons as Array<{ path: string; schedule: string }>;
  assert.equal(vercelCrons.length, 23);
  assert.equal(LEGACY_CRON_EXECUTION_PATHS.length, 23);
  assert.deepEqual(
    LEGACY_CRON_EXECUTION_PATHS.map((c) => c.path),
    vercelCrons.map((c) => c.path)
  );
  assert.equal(buildNationalSyncRegistry().length, 88);
});

test('G8.1 격리 PostgreSQL(TEST_DATABASE_URL) 실DB 동시성 검증', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const testUrl = process.env.TEST_DATABASE_URL!;
  const parsed = new URL(testUrl);
  assert.ok(
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost',
    `Refusing non-local TEST_DATABASE_URL host: ${parsed.hostname}`
  );

  const { PrismaClient } = await import('@prisma/client');
  const { PrismaNationalRegionStateStore } = await import('./national-prisma-stores');
  const pg1 = new PrismaClient({ datasources: { db: { url: testUrl } } });
  const pg2 = new PrismaClient({ datasources: { db: { url: testUrl } } });

  try {
    // Clean any leftover test rows
    await pg1.syncDistributedLock.deleteMany({});
    await pg1.syncTaskQueue.deleteMany({});
    await pg1.dailyMolitOperationQuotaLedger.deleteMany({});
    await pg1.dailyMolitQuotaLedger.deleteMany({});
    await pg1.nationalSyncRegionState.deleteMany({});

    const lockStore = new PrismaDistributedLockStore(pg1);
    const quotaStore = new PrismaMolitQuotaStore(pg1, 10_000, 2_000);
    const queue = new PrismaSyncTaskQueue(pg1, lockStore, quotaStore);
    const stateStore = new PrismaNationalRegionStateStore(pg1);
    const t0 = Date.UTC(2026, 11, 7, 2, 0, 0);

    // 1. 동일 작업 10개 워커 동시 선점 -> 1개만 성공
    const race10 = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        lockStore.acquire({
          lockKey: 'sync:SALE:41500:202612',
          ownerId: `pg-worker-${idx}`,
          ttlMs: 20_000,
          nowMs: t0,
        })
      )
    );
    assert.equal(race10.filter((r) => r.ok).length, 1);
    assert.equal(race10.filter((r) => !r.ok).length, 9);

    // 2. 서로 다른 작업은 병렬 선점 가능
    const parallelOther = await lockStore.acquire({
      lockKey: 'sync:SALE:41250:202612',
      ownerId: 'pg-worker-other',
      ttlMs: 20_000,
      nowMs: t0,
    });
    assert.equal(parallelOther.ok, true);

    // 3~5. TTL 만료 + 소유권 회복 + Fencing Token 지연 커밋 차단 + 중복 선점 방지
    await queue.enqueue({ dataset: 'SALE', lawdCd: '41550', dealYmd: '202612', priority: 'CRON' });
    await queue.enqueue({ dataset: 'SALE', lawdCd: '41550', dealYmd: '202612', priority: 'CRON' });
    const claimA = await queue.claimNextTask({ ownerId: 'pg-old', nowMs: t0, ttlMs: 2_000 });
    assert.equal(claimA.ok, true);
    if (!claimA.ok) return;

    const claimDup = await queue.claimNextTask({ ownerId: 'pg-dup', nowMs: t0 + 500 });
    assert.equal(claimDup.ok, false);

    // TTL 만료 후 pg-new 획득
    const reacquire = await lockStore.acquire({
      lockKey: claimA.lockKey,
      ownerId: 'pg-new',
      ttlMs: 20_000,
      nowMs: t0 + 3_000,
    });
    assert.equal(reacquire.ok, true);
    if (!reacquire.ok) return;
    assert.ok(reacquire.lock.fencingToken > claimA.fencingToken);

    // 지연된 pg-old 커밋은 STALE_FENCING_TOKEN 차단
    const stale = await queue.completeWithFencing({
      taskKey: claimA.taskKey,
      lockKey: claimA.lockKey,
      ownerId: 'pg-old',
      fencingToken: claimA.fencingToken,
      nowMs: t0 + 3_500,
      finalStatus: 'COMPLETE',
      checkpoint: { lastPage: 1, fetched: 10, inserted: 10, updated: 0 },
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.reason, 'STALE_FENCING_TOKEN');

    // 6~7. 실패 후 백오프 영속화 및 체크포인트 재개
    await queue.failWithBackoff({
      taskKey: claimA.taskKey,
      lockKey: claimA.lockKey,
      ownerId: 'pg-new',
      fencingToken: reacquire.lock.fencingToken,
      nowMs: t0 + 4_000,
      error: 'UPSTREAM_503',
      partialCheckpoint: { lastPage: 3, fetched: 300, inserted: 250 },
      backoffMs: 5_000,
    });
    const earlyRetry = await queue.claimNextTask({ ownerId: 'pg-resume', nowMs: t0 + 6_000 });
    assert.equal(earlyRetry.ok, false);

    // 11. 프로세스 재시작 시뮬레이션(새 PrismaClient pg2) 후 영속 상태 확인 및 완료
    const queueAfterRestart = new PrismaSyncTaskQueue(
      pg2,
      new PrismaDistributedLockStore(pg2),
      new PrismaMolitQuotaStore(pg2, 10_000, 2_000)
    );
    const resumed = await queueAfterRestart.claimNextTask({ ownerId: 'pg-resume', nowMs: t0 + 10_000 });
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;

    const done = await queueAfterRestart.completeWithFencing({
      taskKey: resumed.taskKey,
      lockKey: resumed.lockKey,
      ownerId: 'pg-resume',
      fencingToken: resumed.fencingToken,
      nowMs: t0 + 11_000,
      finalStatus: 'COMPLETE',
      checkpoint: { lastPage: 4, fetched: 350, inserted: 300, updated: 0 },
    });
    assert.equal(done.ok, true);
    await stateStore.recordSuccess({ sidoCode: '41', lawdCd: '41550', collectedYm: '202612', nowMs: t0 + 11_000 });

    // 8~10. 동시 쿼터 예약(2,000 Cron 예약선 유지) + 불확실 호출 이중 반환 방지
    const qDay = t0 + 24 * 60 * 60 * 1000;
    const parallelBackfill = await Promise.all(
      Array.from({ length: 10 }, () => quotaStore.reserveAtomic({ priority: 'BACKFILL', calls: 1_000, nowMs: qDay }))
    );
    // 일일 10,000 - Cron 예약 2,000 = 8,000 한도이므로 8개만 성공, 2개는 차단
    assert.equal(parallelBackfill.filter((r) => r.ok).length, 8);
    assert.equal(parallelBackfill.filter((r) => !r.ok).length, 2);

    const kstDate = parallelBackfill.find((r) => r.ok)?.kstDate;
    assert.ok(kstDate);
    await quotaStore.finalizeCallOutcome({
      kstDate: kstDate!,
      calls: 50,
      outcome: 'TIMEOUT_UNCERTAIN',
      nowMs: qDay + 1_000,
    });
    const ledgerRow = await pg2.dailyMolitQuotaLedger.findUnique({ where: { kstDate: kstDate! } });
    assert.equal(ledgerRow?.uncertainCalls, 50);
    // Cron은 2,000 보호 풀 내에서 정상 예약 가능
    const cronOk = await quotaStore.reserveAtomic({ priority: 'CRON', calls: 100, nowMs: qDay + 2_000 });
    assert.equal(cronOk.ok, true);
  } finally {
    // 12. 전용 테스트 데이터 정리
    await pg1.syncDistributedLock.deleteMany({});
    await pg1.syncTaskQueue.deleteMany({});
    await pg1.dailyMolitQuotaLedger.deleteMany({});
    await pg1.nationalSyncRegionState.deleteMany({});
    await pg1.$disconnect();
    await pg2.$disconnect();
  }
});
