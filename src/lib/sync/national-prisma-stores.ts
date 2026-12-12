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
import { nextOperationProviderRemaining, type OperationLedgerSnapshot } from './molit-quota-drift';

export type PrismaClientLike = Pick<
  PrismaClient,
  | '$transaction'
  | '$queryRawUnsafe'
  | '$executeRawUnsafe'
  | 'syncDistributedLock'
  | 'syncTaskQueue'
  | 'dailyMolitQuotaLedger'
  | 'dailyMolitOperationQuotaLedger'
  | 'nationalSyncRegionState'
>;

export type MolitOperationKey =
  | 'APT_SALE'
  | 'APT_RENT'
  | 'OFFICETEL_SALE'
  | 'OFFICETEL_RENT'
  | 'GENERAL';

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

  /** 읽기 전용 — 당일 오퍼레이션 원장 한 줄. 없으면 null(행을 만들지 않는다). */
  async readOperationSnapshot(kstDate: string, operationKey: MolitOperationKey): Promise<OperationLedgerSnapshot | null> {
    const row = await this.prisma.dailyMolitOperationQuotaLedger.findUnique({
      where: { daily_molit_op_quota_key: { kstDate, operationKey } },
    });
    if (!row) return null;
    return {
      kstDate: row.kstDate,
      operationKey: row.operationKey,
      dailyLimit: row.dailyLimit,
      cronReserve: row.cronReserve,
      reservedCalls: row.reservedCalls,
      consumedCalls: row.consumedCalls,
      uncertainCalls: row.uncertainCalls,
      providerRemaining: row.providerReportedRemaining,
      providerReportedAtMs: row.providerReportedAt ? row.providerReportedAt.getTime() : null,
      providerResetConfirmed: row.providerResetConfirmed,
    };
  }

  async reserveAtomic(params: {
    priority: QuotaPriority;
    calls: number;
    nowMs: number;
    operationKey?: MolitOperationKey;
    requireProviderResetForBackfill?: boolean;
  }): Promise<{ ok: true; kstDate: string; operationKey: MolitOperationKey; remainingAfter: number } | { ok: false; reason: string }> {
    const kstDate = kstDateOf(params.nowMs);
    const operationKey: MolitOperationKey = params.operationKey ?? 'GENERAL';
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
      await tx.$executeRawUnsafe(
        `INSERT INTO "daily_molit_operation_quota_ledgers" ("kst_date", "operation_key", "daily_limit", "cron_reserve", "updated_at")
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT ("kst_date", "operation_key") DO NOTHING`,
        kstDate,
        operationKey,
        this.dailyLimit,
        this.cronReserve
      );

      const minRemainingAfter = params.priority === 'BACKFILL' ? this.cronReserve : 0;
      const requireReset = params.priority === 'BACKFILL' && Boolean(params.requireProviderResetForBackfill);

      // 1. 오퍼레이션별 한도 + 제공자 오퍼레이션 잔여량 선검증
      const opRows = await tx.$queryRawUnsafe<
        Array<{
          daily_limit: number;
          reserved_calls: number;
          consumed_calls: number;
          uncertain_calls: number;
          provider_reported_remaining: number | null;
        }>
      >(
        `UPDATE "daily_molit_operation_quota_ledgers"
         SET "reserved_calls" = "reserved_calls" + $3,
             "updated_at" = NOW()
         WHERE "kst_date" = $1
           AND "operation_key" = $2
           AND ($4 = false OR "provider_reset_confirmed" = true)
           AND (
             LEAST(
               GREATEST(0, "daily_limit" - ("reserved_calls" + "consumed_calls" + "uncertain_calls")),
               COALESCE("provider_reported_remaining", "daily_limit")
             ) - $3
           ) >= $5
         RETURNING "daily_limit", "reserved_calls", "consumed_calls", "uncertain_calls", "provider_reported_remaining"`,
        kstDate,
        operationKey,
        calls,
        requireReset,
        minRemainingAfter
      );

      if (opRows.length === 0) {
        const opLedger = await tx.dailyMolitOperationQuotaLedger.findUnique({
          where: { daily_molit_op_quota_key: { kstDate, operationKey } },
        });
        if (!opLedger) return { ok: false as const, reason: 'OP_LEDGER_NOT_FOUND' };
        if (requireReset && !opLedger.providerResetConfirmed) {
          return { ok: false as const, reason: 'PROVIDER_RESET_UNCONFIRMED' };
        }
        const opInternal = Math.max(
          0,
          opLedger.dailyLimit - (opLedger.reservedCalls + opLedger.consumedCalls + opLedger.uncertainCalls)
        );
        const opEff =
          opLedger.providerReportedRemaining != null
            ? Math.min(opInternal, opLedger.providerReportedRemaining)
            : opInternal;
        if (opEff < calls) return { ok: false as const, reason: 'QUOTA_EXHAUSTED' };
        return { ok: false as const, reason: 'QUOTA_RESERVE_PROTECTED' };
      }

      // 2. 전체 계정 합산 한도 검증 (모든 오퍼레이션 합계 보호)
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
             GREATEST(0, "daily_limit" - ("reserved_calls" + "consumed_calls" + "uncertain_calls")) - $2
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
        const opU = opRows[0];
        const globalInternalAfter = Math.max(0, u.daily_limit - (u.reserved_calls + u.consumed_calls + u.uncertain_calls));
        const opInternalAfter = Math.max(0, opU.daily_limit - (opU.reserved_calls + opU.consumed_calls + opU.uncertain_calls));
        const opEffAfter =
          opU.provider_reported_remaining != null
            ? Math.min(opInternalAfter, opU.provider_reported_remaining)
            : opInternalAfter;
        const remainingAfter = Math.min(globalInternalAfter, opEffAfter);
        return { ok: true as const, kstDate, operationKey, remainingAfter };
      }

      // 전체 계정 한도 초과 시 방금 증가시킨 오퍼레이션 예약분을 롤백(트랜잭션 내 또는 명시 차감)
      await tx.$executeRawUnsafe(
        `UPDATE "daily_molit_operation_quota_ledgers"
         SET "reserved_calls" = GREATEST(0, "reserved_calls" - $3), "updated_at" = NOW()
         WHERE "kst_date" = $1 AND "operation_key" = $2`,
        kstDate,
        operationKey,
        calls
      );

      const ledger = await tx.dailyMolitQuotaLedger.findUnique({ where: { kstDate } });
      if (!ledger) return { ok: false as const, reason: 'LEDGER_NOT_FOUND' };
      if (requireReset && !ledger.providerResetConfirmed) {
        return { ok: false as const, reason: 'PROVIDER_RESET_UNCONFIRMED' };
      }
      const internalRemaining = Math.max(
        0,
        ledger.dailyLimit - (ledger.reservedCalls + ledger.consumedCalls + ledger.uncertainCalls)
      );
      if (internalRemaining < calls) {
        return { ok: false as const, reason: 'QUOTA_EXHAUSTED' };
      }
      return { ok: false as const, reason: 'QUOTA_RESERVE_PROTECTED' };
    });
  }

  /**
   * 예약된 호출의 실제 결과 반영:
   * - 전역 원장(daily_molit_quota_ledgers): 전체 소비/불확실 합산, 전역 잔여량은 LEAST로 보수 유지
   * - 오퍼레이션 원장(daily_molit_operation_quota_ledgers): API별 잔여량 독립 보존 + 역순 오래된 응답 덮어쓰기 차단
   */
  async finalizeCallOutcome(params: {
    kstDate: string;
    calls: number;
    outcome: CallOutcome;
    operationKey?: MolitOperationKey;
    providerRemaining?: number | null;
    nowMs: number;
  }): Promise<void> {
    const calls = Math.max(1, Math.floor(params.calls));
    const operationKey: MolitOperationKey = params.operationKey ?? 'GENERAL';
    const hasProviderRemaining =
      params.providerRemaining != null && Number.isFinite(params.providerRemaining);
    const parsedRemaining = hasProviderRemaining
      ? Math.max(0, Math.floor(params.providerRemaining!))
      : null;
    const reportedAt = new Date(params.nowMs);

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "daily_molit_quota_ledgers" ("kst_date", "daily_limit", "cron_reserve", "updated_at")
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT ("kst_date") DO NOTHING`,
        params.kstDate,
        this.dailyLimit,
        this.cronReserve
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "daily_molit_operation_quota_ledgers" ("kst_date", "operation_key", "daily_limit", "cron_reserve", "updated_at")
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT ("kst_date", "operation_key") DO NOTHING`,
        params.kstDate,
        operationKey,
        this.dailyLimit,
        this.cronReserve
      );

      const ledger = await tx.dailyMolitQuotaLedger.findUnique({ where: { kstDate: params.kstDate } });
      if (!ledger) return;
      const releaseReserved = Math.min(ledger.reservedCalls, calls);

      // 전역 원장: LEAST로 보수적 하한만 반영해 타 API의 높은 잔여량이 낮은 API 잔여량을 덮어쓰지 못하게 함
      const nextGlobalProviderRemaining =
        parsedRemaining != null
          ? ledger.providerReportedRemaining != null
            ? Math.min(ledger.providerReportedRemaining, parsedRemaining)
            : parsedRemaining
          : undefined;

      await tx.dailyMolitQuotaLedger.update({
        where: { kstDate: params.kstDate },
        data: {
          reservedCalls: { decrement: releaseReserved },
          ...(params.outcome === 'TIMEOUT_UNCERTAIN'
            ? { uncertainCalls: { increment: calls } }
            : { consumedCalls: { increment: calls } }),
          ...(nextGlobalProviderRemaining !== undefined
            ? {
                providerReportedRemaining: nextGlobalProviderRemaining,
                providerReportedAt: reportedAt,
                providerResetConfirmed: nextGlobalProviderRemaining > ledger.cronReserve,
              }
            : {}),
        },
      });

      // 오퍼레이션별 원장: 최신 응답 시각(nowMs >= providerReportedAt)일 때만 잔여량 갱신(역순 도착 차단)
      const opLedger = await tx.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate: params.kstDate, operationKey } },
      });
      if (opLedger) {
        const opRelease = Math.min(opLedger.reservedCalls, calls);
        const nextOpRemaining = nextOperationProviderRemaining(
          { reportedAtMs: opLedger.providerReportedAt ? opLedger.providerReportedAt.getTime() : null },
          { remaining: parsedRemaining, nowMs: params.nowMs }
        );

        await tx.dailyMolitOperationQuotaLedger.update({
          where: { daily_molit_op_quota_key: { kstDate: params.kstDate, operationKey } },
          data: {
            reservedCalls: { decrement: opRelease },
            ...(params.outcome === 'TIMEOUT_UNCERTAIN'
              ? { uncertainCalls: { increment: calls } }
              : { consumedCalls: { increment: calls } }),
            ...(nextOpRemaining !== undefined
              ? {
                  providerReportedRemaining: nextOpRemaining,
                  providerReportedAt: reportedAt,
                  providerResetConfirmed: nextOpRemaining > opLedger.cronReserve,
                }
              : {}),
          },
        });
      }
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
