/**
 * NATIONAL_PRISMA_STORES_V1 — PostgreSQL/Prisma 기반 전국 공통 수집 엔진 영속화 어댑터.
 *
 * - PrismaDistributedLockStore: 원자적 UPSERT(ON CONFLICT WHERE expires_at <= now) + 단조 증가 fencing_token
 * - PrismaMolitQuotaStore: 원자적 일일 쿼터 예약 + 불확실 호출(타임아웃 등) 미반환 보호 + KST 리셋 검증
 * - PrismaSyncTaskQueue: 트랜잭션 기반 작업 선점 + DB 레벨 fencing_token 검증 커밋
 * - PrismaNationalRegionStateStore: 지역별 수집 상태·오류·재시도 영속화
 */

import type { PrismaClient } from '@prisma/client';
import {
  type AcquireLockResult,
  type DistributedLockStore,
  type FencingCheckResult,
  type LockRecord,
  type RenewLockResult,
  buildSyncCellLockKey,
} from './national-distributed-lock';
import { CRON_MOLIT_QUOTA_RESERVE, kstDateOf } from './molit-quota-guard';
import type { QuotaPriority } from './national-quota-manager';
import type { SyncTaskCheckpoint, SyncTaskDataset, SyncTaskStatus } from './national-sync-queue';

export type PrismaClientLike = Pick<
  PrismaClient,
  | '$transaction'
  | '$queryRawUnsafe'
  | '$executeRawUnsafe'
  | 'syncDistributedLock'
  | 'syncTaskQueue'
  | 'dailyMolitQuotaLedger'
  | 'nationalSyncRegionState'
>;

export class PrismaDistributedLockStore implements DistributedLockStore {
  constructor(private readonly prisma: PrismaClientLike) {}

  async acquire(params: {
    lockKey: string;
    ownerId: string;
    ttlMs: number;
    nowMs: number;
  }): Promise<AcquireLockResult> {
    const now = new Date(params.nowMs);
    const expires = new Date(params.nowMs + params.ttlMs);

    const rows = await this.prisma.$queryRawUnsafe<
      Array<{
        lock_key: string;
        owner_id: string;
        fencing_token: number;
        acquired_at: Date;
        expires_at: Date;
      }>
    >(
      `INSERT INTO "sync_distributed_locks" ("lock_key", "owner_id", "fencing_token", "acquired_at", "expires_at", "updated_at")
       VALUES ($1, $2, 1, $3, $4, $3)
       ON CONFLICT ("lock_key") DO UPDATE
       SET "owner_id" = EXCLUDED."owner_id",
           "fencing_token" = "sync_distributed_locks"."fencing_token" + 1,
           "acquired_at" = EXCLUDED."acquired_at",
           "expires_at" = EXCLUDED."expires_at",
           "updated_at" = EXCLUDED."updated_at"
       WHERE "sync_distributed_locks"."expires_at" <= $3
       RETURNING "lock_key", "owner_id", "fencing_token", "acquired_at", "expires_at"`,
      params.lockKey,
      params.ownerId,
      now,
      expires
    );

    if (rows.length > 0) {
      const r = rows[0];
      return {
        ok: true,
        lock: {
          lockKey: r.lock_key,
          ownerId: r.owner_id,
          fencingToken: Number(r.fencing_token),
          acquiredAtMs: new Date(r.acquired_at).getTime(),
          expiresAtMs: new Date(r.expires_at).getTime(),
        },
      };
    }

    const holder = await this.getLock(params.lockKey);
    return {
      ok: false,
      reason: 'LOCK_HELD',
      currentOwner: holder?.ownerId ?? 'unknown',
      expiresAtMs: holder?.expiresAtMs ?? params.nowMs + params.ttlMs,
    };
  }

  async renew(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    ttlMs: number;
    nowMs: number;
  }): Promise<RenewLockResult> {
    const now = new Date(params.nowMs);
    const nextExpires = new Date(params.nowMs + params.ttlMs);
    const res = await this.prisma.syncDistributedLock.updateMany({
      where: {
        lockKey: params.lockKey,
        ownerId: params.ownerId,
        fencingToken: params.fencingToken,
        expiresAt: { gt: now },
      },
      data: { expiresAt: nextExpires },
    });

    if (res.count === 1) {
      const lock = await this.getLock(params.lockKey);
      if (lock) return { ok: true, lock };
    }

    const existing = await this.getLock(params.lockKey);
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.ownerId !== params.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (existing.fencingToken !== params.fencingToken) return { ok: false, reason: 'FENCING_MISMATCH' };
    return { ok: false, reason: 'LOCK_EXPIRED' };
  }

  async release(params: { lockKey: string; ownerId: string; fencingToken: number }): Promise<boolean> {
    const res = await this.prisma.syncDistributedLock.deleteMany({
      where: {
        lockKey: params.lockKey,
        ownerId: params.ownerId,
        fencingToken: params.fencingToken,
      },
    });
    return res.count > 0;
  }

  async verifyFencing(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<FencingCheckResult> {
    const existing = await this.getLock(params.lockKey);
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.fencingToken !== params.fencingToken) return { ok: false, reason: 'STALE_FENCING_TOKEN' };
    if (existing.ownerId !== params.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (existing.expiresAtMs <= params.nowMs) return { ok: false, reason: 'LOCK_EXPIRED' };
    return { ok: true };
  }

  async getLock(lockKey: string): Promise<LockRecord | null> {
    const row = await this.prisma.syncDistributedLock.findUnique({ where: { lockKey } });
    if (!row) return null;
    return {
      lockKey: row.lockKey,
      ownerId: row.ownerId,
      fencingToken: row.fencingToken,
      acquiredAtMs: row.acquiredAt.getTime(),
      expiresAtMs: row.expiresAt.getTime(),
    };
  }
}

export type CallOutcome = 'SUCCESS' | 'HTTP_429' | 'HTTP_5XX' | 'TIMEOUT_UNCERTAIN';

export class PrismaMolitQuotaStore {
  constructor(
    private readonly prisma: PrismaClientLike,
    private readonly dailyLimit: number = 10_000,
    private readonly cronReserve: number = CRON_MOLIT_QUOTA_RESERVE
  ) {}

  async reserveAtomic(params: {
    priority: QuotaPriority;
    calls: number;
    nowMs: number;
    requireProviderResetForBackfill?: boolean;
  }): Promise<{ ok: true; kstDate: string; remainingAfter: number } | { ok: false; reason: string }> {
    const kstDate = kstDateOf(params.nowMs);
    const calls = Math.max(1, Math.floor(params.calls));

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "daily_molit_quota_ledgers" ("kst_date", "daily_limit", "cron_reserve", "updated_at")
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT ("kst_date") DO NOTHING`,
        kstDate,
        this.dailyLimit,
        this.cronReserve
      );

      const minRemainingAfter = params.priority === 'BACKFILL' ? this.cronReserve : 0;
      const requireReset = params.priority === 'BACKFILL' && Boolean(params.requireProviderResetForBackfill);

      const updatedRows = await tx.$queryRawUnsafe<
        Array<{
          daily_limit: number;
          cron_reserve: number;
          reserved_calls: number;
          consumed_calls: number;
          uncertain_calls: number;
          provider_reported_remaining: number | null;
        }>
      >(
        `UPDATE "daily_molit_quota_ledgers"
         SET "reserved_calls" = "reserved_calls" + $2,
             "cron_calls_used" = "cron_calls_used" + CASE WHEN $3 = 'CRON' THEN $2 ELSE 0 END,
             "backfill_calls_used" = "backfill_calls_used" + CASE WHEN $3 = 'BACKFILL' THEN $2 ELSE 0 END,
             "updated_at" = NOW()
         WHERE "kst_date" = $1
           AND ($4 = false OR "provider_reset_confirmed" = true)
           AND (
             LEAST(
               GREATEST(0, "daily_limit" - ("reserved_calls" + "consumed_calls" + "uncertain_calls")),
               COALESCE("provider_reported_remaining", "daily_limit")
             ) - $2
           ) >= $5
         RETURNING "daily_limit", "cron_reserve", "reserved_calls", "consumed_calls", "uncertain_calls", "provider_reported_remaining"`,
        kstDate,
        calls,
        params.priority,
        requireReset,
        minRemainingAfter
      );

      if (updatedRows.length > 0) {
        const u = updatedRows[0];
        const internalAfter = Math.max(0, u.daily_limit - (u.reserved_calls + u.consumed_calls + u.uncertain_calls));
        const remainingAfter =
          u.provider_reported_remaining != null
            ? Math.min(internalAfter, u.provider_reported_remaining)
            : internalAfter;
        return { ok: true as const, kstDate, remainingAfter };
      }

      const ledger = await tx.dailyMolitQuotaLedger.findUnique({ where: { kstDate } });
      if (!ledger) return { ok: false as const, reason: 'LEDGER_NOT_FOUND' };
      if (requireReset && !ledger.providerResetConfirmed) {
        return { ok: false as const, reason: 'PROVIDER_RESET_UNCONFIRMED' };
      }
      const internalRemaining = Math.max(
        0,
        ledger.dailyLimit - (ledger.reservedCalls + ledger.consumedCalls + ledger.uncertainCalls)
      );
      const effectiveRemaining =
        ledger.providerReportedRemaining != null
          ? Math.min(internalRemaining, ledger.providerReportedRemaining)
          : internalRemaining;
      if (effectiveRemaining < calls) {
        return { ok: false as const, reason: 'QUOTA_EXHAUSTED' };
      }
      return { ok: false as const, reason: 'QUOTA_RESERVE_PROTECTED' };
    });
  }

  /**
   * 예약된 호출의 실제 결과 반영:
   * - SUCCESS / HTTP_429 / HTTP_5XX: reserved -> consumed 전환
   * - TIMEOUT_UNCERTAIN: reserved -> uncertain 전환 (절대 반환하지 않음)
   */
  async finalizeCallOutcome(params: {
    kstDate: string;
    calls: number;
    outcome: CallOutcome;
    providerRemaining?: number | null;
    nowMs: number;
  }): Promise<void> {
    const calls = Math.max(1, Math.floor(params.calls));
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "daily_molit_quota_ledgers" ("kst_date", "daily_limit", "cron_reserve", "updated_at")
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT ("kst_date") DO NOTHING`,
        params.kstDate,
        this.dailyLimit,
        this.cronReserve
      );
      const ledger = await tx.dailyMolitQuotaLedger.findUnique({ where: { kstDate: params.kstDate } });
      if (!ledger) return;
      const releaseReserved = Math.min(ledger.reservedCalls, calls);

      await tx.dailyMolitQuotaLedger.update({
        where: { kstDate: params.kstDate },
        data: {
          reservedCalls: { decrement: releaseReserved },
          ...(params.outcome === 'TIMEOUT_UNCERTAIN'
            ? { uncertainCalls: { increment: calls } }
            : { consumedCalls: { increment: calls } }),
          ...(params.providerRemaining != null && Number.isFinite(params.providerRemaining)
            ? {
                providerReportedRemaining: Math.max(0, Math.floor(params.providerRemaining)),
                providerReportedAt: new Date(params.nowMs),
                providerResetConfirmed: params.providerRemaining > ledger.cronReserve,
              }
            : {}),
        },
      });
    });
  }
}

export class PrismaSyncTaskQueue {
  constructor(
    private readonly prisma: PrismaClientLike,
    private readonly lockStore: DistributedLockStore,
    private readonly quotaStore: PrismaMolitQuotaStore
  ) {}

  async enqueue(input: {
    dataset: SyncTaskDataset;
    lawdCd: string;
    dealYmd: string;
    priority: QuotaPriority;
    maxRetries?: number;
  }): Promise<void> {
    const taskKey = `${input.dataset}:${input.lawdCd}:${input.dealYmd}`;
    await this.prisma.syncTaskQueue.upsert({
      where: { taskKey },
      create: {
        taskKey,
        dataset: input.dataset,
        lawdCd: input.lawdCd,
        dealYmd: input.dealYmd,
        priority: input.priority,
        status: 'PENDING',
        maxRetries: input.maxRetries ?? 3,
      },
      update: {},
    });
  }

  async claimNextTask(params: {
    ownerId: string;
    nowMs: number;
    ttlMs?: number;
    estimatedCalls?: number;
  }): Promise<
    | {
        ok: true;
        taskKey: string;
        dataset: SyncTaskDataset;
        lawdCd: string;
        dealYmd: string;
        lockKey: string;
        fencingToken: number;
        kstDate: string;
      }
    | { ok: false; reason: 'EMPTY' | 'QUOTA_BLOCKED' | 'ALL_LOCKED' }
  > {
    const now = new Date(params.nowMs);
    const candidates = await this.prisma.syncTaskQueue.findMany({
      where: {
        OR: [
          { status: { in: ['PENDING', 'PARTIAL'] } },
          { status: 'FAILED', nextRetryAt: { lte: now } },
        ],
      },
      orderBy: [{ priority: 'asc' }, { taskKey: 'asc' }],
      take: 25,
    });

    const eligible = candidates.filter((c) => c.status !== 'FAILED' || c.retryCount < c.maxRetries);
    if (eligible.length === 0) return { ok: false, reason: 'EMPTY' };

    let sawLocked = false;
    for (const c of eligible) {
      const lockKey = buildSyncCellLockKey(c.dataset, c.lawdCd, c.dealYmd);
      const lockRes = await this.lockStore.acquire({
        lockKey,
        ownerId: params.ownerId,
        ttlMs: params.ttlMs ?? 60_000,
        nowMs: params.nowMs,
      });
      if (!lockRes.ok) {
        sawLocked = true;
        continue;
      }

      const quotaRes = await this.quotaStore.reserveAtomic({
        priority: c.priority as QuotaPriority,
        calls: params.estimatedCalls ?? 1,
        nowMs: params.nowMs,
      });
      if (!quotaRes.ok) {
        await this.lockStore.release({
          lockKey,
          ownerId: params.ownerId,
          fencingToken: lockRes.lock.fencingToken,
        });
        return { ok: false, reason: 'QUOTA_BLOCKED' };
      }

      await this.prisma.syncTaskQueue.update({
        where: { taskKey: c.taskKey },
        data: {
          status: 'RUNNING',
          claimedBy: params.ownerId,
          lastFencingToken: lockRes.lock.fencingToken,
        },
      });

      return {
        ok: true,
        taskKey: c.taskKey,
        dataset: c.dataset as SyncTaskDataset,
        lawdCd: c.lawdCd,
        dealYmd: c.dealYmd,
        lockKey,
        fencingToken: lockRes.lock.fencingToken,
        kstDate: quotaRes.kstDate,
      };
    }

    return { ok: false, reason: sawLocked ? 'ALL_LOCKED' : 'EMPTY' };
  }

  /**
   * DB 트랜잭션 내부에서 실제 락·fencingToken을 검증한 뒤에만 작업 완료를 커밋한다.
   */
  async completeWithFencing(params: {
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    finalStatus: Extract<SyncTaskStatus, 'COMPLETE' | 'PARTIAL'>;
    checkpoint: SyncTaskCheckpoint;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const result = await this.prisma.$transaction(async (tx) => {
      const lock = await tx.syncDistributedLock.findUnique({ where: { lockKey: params.lockKey } });
      if (!lock) return { ok: false as const, reason: 'LOCK_NOT_FOUND' };
      if (lock.fencingToken !== params.fencingToken) return { ok: false as const, reason: 'STALE_FENCING_TOKEN' };
      if (lock.ownerId !== params.ownerId) return { ok: false as const, reason: 'OWNER_MISMATCH' };
      if (lock.expiresAt.getTime() <= params.nowMs) return { ok: false as const, reason: 'LOCK_EXPIRED' };

      await tx.syncTaskQueue.update({
        where: { taskKey: params.taskKey },
        data: {
          status: params.finalStatus,
          lastPage: params.checkpoint.lastPage,
          fetchedCount: params.checkpoint.fetched,
          insertedCount: params.checkpoint.inserted,
          updatedCount: params.checkpoint.updated,
          lastError: null,
          completedAt: params.finalStatus === 'COMPLETE' ? new Date(params.nowMs) : null,
        },
      });
      await tx.syncDistributedLock.deleteMany({
        where: {
          lockKey: params.lockKey,
          ownerId: params.ownerId,
          fencingToken: params.fencingToken,
        },
      });
      return { ok: true as const };
    });

    return result;
  }

  async failWithBackoff(params: {
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    error: string;
    partialCheckpoint?: Partial<SyncTaskCheckpoint>;
    backoffMs?: number;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.syncTaskQueue.findUnique({ where: { taskKey: params.taskKey } });
      if (current) {
        const nextRetry = current.retryCount + 1;
        await tx.syncTaskQueue.update({
          where: { taskKey: params.taskKey },
          data: {
            status: 'FAILED',
            retryCount: nextRetry,
            lastError: params.error,
            nextRetryAt: new Date(params.nowMs + (params.backoffMs ?? 30_000 * nextRetry)),
            ...(params.partialCheckpoint?.lastPage !== undefined ? { lastPage: params.partialCheckpoint.lastPage } : {}),
            ...(params.partialCheckpoint?.fetched !== undefined ? { fetchedCount: params.partialCheckpoint.fetched } : {}),
            ...(params.partialCheckpoint?.inserted !== undefined ? { insertedCount: params.partialCheckpoint.inserted } : {}),
            ...(params.partialCheckpoint?.updated !== undefined ? { updatedCount: params.partialCheckpoint.updated } : {}),
          },
        });
      }
      await tx.syncDistributedLock.deleteMany({
        where: { lockKey: params.lockKey, ownerId: params.ownerId, fencingToken: params.fencingToken },
      });
    });
  }
}

export class PrismaNationalRegionStateStore {
  constructor(private readonly prisma: PrismaClientLike) {}

  async recordSuccess(params: {
    sidoCode: string;
    lawdCd: string;
    collectedYm: string;
    nowMs: number;
  }): Promise<void> {
    await this.prisma.nationalSyncRegionState.upsert({
      where: { lawdCd: params.lawdCd },
      create: {
        sidoCode: params.sidoCode,
        lawdCd: params.lawdCd,
        lastSuccessAt: new Date(params.nowMs),
        lastCollectedYm: params.collectedYm,
        errorStatus: 'OK',
        retryCount: 0,
      },
      update: {
        lastSuccessAt: new Date(params.nowMs),
        lastCollectedYm: params.collectedYm,
        errorStatus: 'OK',
        retryCount: 0,
        lastError: null,
      },
    });
  }
}
