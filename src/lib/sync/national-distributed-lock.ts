/**
 * NATIONAL_DISTRIBUTED_LOCK_V1 — DB 기반 분산 락 & Fencing Token 설계/구현.
 *
 * 여러 Cron 또는 수동 백필 워커가 동시에 실행되어도 동일 (dataset, lawdCd, dealYmd) 셀의
 * 중복 실행을 방지하고, 락 만료 후 지연 완료된 이전 실행이 최신 결과를 덮어쓰지 못하도록
 * 단조 증가하는 `fencingToken`으로 쓰기를 보호한다.
 */

export interface LockRecord {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export type AcquireLockResult =
  | { ok: true; lock: LockRecord }
  | { ok: false; reason: 'LOCK_HELD'; currentOwner: string; expiresAtMs: number };

export type RenewLockResult =
  | { ok: true; lock: LockRecord }
  | { ok: false; reason: 'NOT_FOUND' | 'OWNER_MISMATCH' | 'FENCING_MISMATCH' | 'LOCK_EXPIRED' };

export type FencingCheckResult =
  | { ok: true }
  | { ok: false; reason: 'NOT_FOUND' | 'OWNER_MISMATCH' | 'STALE_FENCING_TOKEN' | 'LOCK_EXPIRED' };

export interface DistributedLockStore {
  acquire(params: { lockKey: string; ownerId: string; ttlMs: number; nowMs: number }): Promise<AcquireLockResult>;
  renew(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    ttlMs: number;
    nowMs: number;
  }): Promise<RenewLockResult>;
  release(params: { lockKey: string; ownerId: string; fencingToken: number }): Promise<boolean>;
  verifyFencing(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<FencingCheckResult>;
  getLock(lockKey: string): Promise<LockRecord | null>;
}

export function buildSyncCellLockKey(dataset: string, lawdCd: string, dealYmd: string): string {
  return `sync:${dataset}:${lawdCd}:${dealYmd}`;
}

/**
 * 격리 테스트 및 로컬 시뮬레이션용 원자적 인메모리 분산 락 스토어.
 * 운영 DB 적용 시 동일한 계약을 Prisma `SyncDistributedLock` 테이블 트랜잭션으로 구현한다.
 */
export class InMemoryDistributedLockStore implements DistributedLockStore {
  private locks = new Map<string, LockRecord>();
  private tokenSeq = new Map<string, number>();

  async acquire(params: {
    lockKey: string;
    ownerId: string;
    ttlMs: number;
    nowMs: number;
  }): Promise<AcquireLockResult> {
    const existing = this.locks.get(params.lockKey);
    if (existing && existing.expiresAtMs > params.nowMs) {
      return {
        ok: false,
        reason: 'LOCK_HELD',
        currentOwner: existing.ownerId,
        expiresAtMs: existing.expiresAtMs,
      };
    }

    const nextToken = (this.tokenSeq.get(params.lockKey) ?? 0) + 1;
    this.tokenSeq.set(params.lockKey, nextToken);

    const record: LockRecord = {
      lockKey: params.lockKey,
      ownerId: params.ownerId,
      fencingToken: nextToken,
      acquiredAtMs: params.nowMs,
      expiresAtMs: params.nowMs + params.ttlMs,
    };
    this.locks.set(params.lockKey, record);
    return { ok: true, lock: { ...record } };
  }

  async renew(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    ttlMs: number;
    nowMs: number;
  }): Promise<RenewLockResult> {
    const existing = this.locks.get(params.lockKey);
    if (!existing) return { ok: false, reason: 'NOT_FOUND' };
    if (existing.ownerId !== params.ownerId) return { ok: false, reason: 'OWNER_MISMATCH' };
    if (existing.fencingToken !== params.fencingToken) return { ok: false, reason: 'FENCING_MISMATCH' };
    if (existing.expiresAtMs <= params.nowMs) return { ok: false, reason: 'LOCK_EXPIRED' };

    existing.expiresAtMs = params.nowMs + params.ttlMs;
    return { ok: true, lock: { ...existing } };
  }

  async release(params: { lockKey: string; ownerId: string; fencingToken: number }): Promise<boolean> {
    const existing = this.locks.get(params.lockKey);
    if (!existing) return false;
    if (existing.ownerId !== params.ownerId || existing.fencingToken !== params.fencingToken) {
      return false;
    }
    this.locks.delete(params.lockKey);
    return true;
  }

  async verifyFencing(params: {
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<FencingCheckResult> {
    const existing = this.locks.get(params.lockKey);
    if (!existing) {
      const latestToken = this.tokenSeq.get(params.lockKey) ?? 0;
      return latestToken > params.fencingToken
        ? { ok: false, reason: 'STALE_FENCING_TOKEN' }
        : { ok: false, reason: 'NOT_FOUND' };
    }
    if (existing.fencingToken !== params.fencingToken) {
      return { ok: false, reason: 'STALE_FENCING_TOKEN' };
    }
    if (existing.ownerId !== params.ownerId) {
      return { ok: false, reason: 'OWNER_MISMATCH' };
    }
    if (existing.expiresAtMs <= params.nowMs) {
      return { ok: false, reason: 'LOCK_EXPIRED' };
    }
    return { ok: true };
  }

  async getLock(lockKey: string): Promise<LockRecord | null> {
    const rec = this.locks.get(lockKey);
    return rec ? { ...rec } : null;
  }
}

/**
 * Fencing Token 검증을 통과한 경우에만 커밋 콜백을 실행한다.
 */
export async function commitWithFencing<T>(
  store: DistributedLockStore,
  params: { lockKey: string; ownerId: string; fencingToken: number; nowMs: number },
  commitFn: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const check = await store.verifyFencing(params);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }
  const value = await commitFn();
  return { ok: true, value };
}
