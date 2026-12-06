/**
 * NATIONAL_SYNC_QUEUE_V1 — 전국 공통 작업 큐, 원자적 선점, 체크포인트 재개 및 재시도 제어기.
 *
 * 아키텍처 선택 (Vercel + Supabase 환경):
 * - 지역마다 별도 Cron을 무한 증설하는 방식(PER_REGION_CRON) 대신,
 *   중앙 작업 큐 + 소수 샤드 워커(CENTRAL_QUEUE_WITH_SHARDED_WORKERS) 방식을 채택한다.
 * - 각 워커는 `claimNextTask`로 분산 락(`DistributedLockStore`)과 쿼터(`CentralMolitQuotaManager`)를
 *   동시에 검증한 뒤 셀 단위로 실행하고, `commitWithFencing`으로 늦은 쓰기 덮어쓰기를 차단한다.
 */

import {
  buildSyncCellLockKey,
  commitWithFencing,
  type DistributedLockStore,
} from './national-distributed-lock';
import { CentralMolitQuotaManager, type QuotaPriority } from './national-quota-manager';

export const NATIONAL_SCHEDULER_ARCHITECTURE = {
  selected: 'CENTRAL_QUEUE_WITH_SHARDED_WORKERS',
  rejected: 'PER_REGION_CRON_PROLIFERATION',
  rationale:
    'Vercel Cron 개수 제한·동시 실행 경합·수동 쿼터 계산 문제를 해소하고, 신규 지역은 레지스트리 등록만으로 동일 워커 풀에 편입된다.',
} as const;

export type SyncTaskDataset = 'SALE' | 'RENT' | 'RECHECK';
export type SyncTaskStatus = 'PENDING' | 'RUNNING' | 'COMPLETE' | 'PARTIAL' | 'FAILED';

export interface SyncTaskCheckpoint {
  lastPage: number;
  fetched: number;
  inserted: number;
  updated: number;
}

export interface SyncTaskItem {
  taskKey: string;
  dataset: SyncTaskDataset;
  lawdCd: string;
  dealYmd: string;
  priority: QuotaPriority;
  status: SyncTaskStatus;
  retryCount: number;
  maxRetries: number;
  nextRetryAtMs: number;
  lastError: string | null;
  checkpoint: SyncTaskCheckpoint;
}

export class InMemorySyncTaskQueue {
  private tasks = new Map<string, SyncTaskItem>();

  enqueue(input: {
    dataset: SyncTaskDataset;
    lawdCd: string;
    dealYmd: string;
    priority: QuotaPriority;
    maxRetries?: number;
  }): SyncTaskItem {
    const taskKey = `${input.dataset}:${input.lawdCd}:${input.dealYmd}`;
    const existing = this.tasks.get(taskKey);
    if (existing) return existing;

    const item: SyncTaskItem = {
      taskKey,
      dataset: input.dataset,
      lawdCd: input.lawdCd,
      dealYmd: input.dealYmd,
      priority: input.priority,
      status: 'PENDING',
      retryCount: 0,
      maxRetries: input.maxRetries ?? 3,
      nextRetryAtMs: 0,
      lastError: null,
      checkpoint: { lastPage: 0, fetched: 0, inserted: 0, updated: 0 },
    };
    this.tasks.set(taskKey, item);
    return item;
  }

  getTask(taskKey: string): SyncTaskItem | undefined {
    const t = this.tasks.get(taskKey);
    return t ? { ...t, checkpoint: { ...t.checkpoint } } : undefined;
  }

  /**
   * CRON 우선순위 순으로 실행 가능한 작업 1건을 원자적으로 선점(락 획득 + 쿼터 예약)한다.
   */
  async claimNextTask(params: {
    lockStore: DistributedLockStore;
    quotaManager: CentralMolitQuotaManager;
    ownerId: string;
    nowMs: number;
    ttlMs?: number;
    estimatedCalls?: number;
  }): Promise<
    | { ok: true; task: SyncTaskItem; lockKey: string; fencingToken: number }
    | { ok: false; reason: 'EMPTY' | 'QUOTA_BLOCKED' | 'ALL_LOCKED' }
  > {
    const ttlMs = params.ttlMs ?? 60_000;
    const candidates = Array.from(this.tasks.values())
      .filter((t) => {
        if (t.status === 'COMPLETE') return false;
        if (t.status === 'PENDING' || t.status === 'PARTIAL') return true;
        if (t.status === 'FAILED') {
          return t.retryCount < t.maxRetries && t.nextRetryAtMs <= params.nowMs;
        }
        return false;
      })
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority === 'CRON' ? -1 : 1;
        return a.taskKey.localeCompare(b.taskKey);
      });

    if (candidates.length === 0) {
      return { ok: false, reason: 'EMPTY' };
    }

    let sawLocked = false;
    for (const candidate of candidates) {
      const lockKey = buildSyncCellLockKey(candidate.dataset, candidate.lawdCd, candidate.dealYmd);
      const lockRes = await params.lockStore.acquire({
        lockKey,
        ownerId: params.ownerId,
        ttlMs,
        nowMs: params.nowMs,
      });
      if (!lockRes.ok) {
        sawLocked = true;
        continue;
      }

      const quotaRes = params.quotaManager.reserve({
        priority: candidate.priority,
        calls: params.estimatedCalls ?? 1,
        nowMs: params.nowMs,
      });
      if (!quotaRes.ok) {
        await params.lockStore.release({
          lockKey,
          ownerId: params.ownerId,
          fencingToken: lockRes.lock.fencingToken,
        });
        return { ok: false, reason: 'QUOTA_BLOCKED' };
      }

      candidate.status = 'RUNNING';
      return {
        ok: true,
        task: { ...candidate, checkpoint: { ...candidate.checkpoint } },
        lockKey,
        fencingToken: lockRes.lock.fencingToken,
      };
    }

    return { ok: false, reason: sawLocked ? 'ALL_LOCKED' : 'EMPTY' };
  }

  /**
   * Fencing Token 검증 후 체크포인트 및 완료 상태를 안전하게 커밋한다.
   */
  async completeTaskWithFencing(params: {
    lockStore: DistributedLockStore;
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    finalStatus: 'COMPLETE' | 'PARTIAL';
    checkpoint: SyncTaskCheckpoint;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const res = await commitWithFencing(
      params.lockStore,
      {
        lockKey: params.lockKey,
        ownerId: params.ownerId,
        fencingToken: params.fencingToken,
        nowMs: params.nowMs,
      },
      async () => {
        const task = this.tasks.get(params.taskKey);
        if (!task) throw new Error(`TASK_NOT_FOUND:${params.taskKey}`);
        task.status = params.finalStatus;
        task.checkpoint = { ...params.checkpoint };
        task.lastError = null;
      }
    );

    if (res.ok) {
      await params.lockStore.release({
        lockKey: params.lockKey,
        ownerId: params.ownerId,
        fencingToken: params.fencingToken,
      });
      return { ok: true };
    }
    return { ok: false, reason: res.reason };
  }

  async failTaskWithBackoff(params: {
    lockStore: DistributedLockStore;
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    error: string;
    partialCheckpoint?: Partial<SyncTaskCheckpoint>;
    backoffMs?: number;
  }): Promise<void> {
    const task = this.tasks.get(params.taskKey);
    if (task) {
      task.status = 'FAILED';
      task.retryCount += 1;
      task.lastError = params.error;
      task.nextRetryAtMs = params.nowMs + (params.backoffMs ?? 30_000 * task.retryCount);
      if (params.partialCheckpoint) {
        task.checkpoint = { ...task.checkpoint, ...params.partialCheckpoint };
      }
    }
    await params.lockStore.release({
      lockKey: params.lockKey,
      ownerId: params.ownerId,
      fencingToken: params.fencingToken,
    });
  }
}
