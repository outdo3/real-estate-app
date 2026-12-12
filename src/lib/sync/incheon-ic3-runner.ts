/**
 * INCHEON_IC3_RUNNER_V1 — 인천 백필 실행 코어.
 *
 * G8 공통 엔진의 분산 락(DistributedLockStore) · 작업 큐 체크포인트(sync_task_queue) ·
 * 커버리지 기록(sync_coverage_cells)을 연결한다. DB·네트워크는 전부 주입받는다.
 *
 * 체크포인트 의미:
 *   PENDING  — 아직 끝내지 못함(쿼터 중단 포함). 다시 실행하면 재시도한다.
 *   COMPLETE — 검증 완료 + 커버리지 기록됨. 건너뛴다.
 *   PARTIAL  — 행은 반영했지만 "완료"라고 말할 수 없음. 현재 진행 월은 다시 수집하고,
 *              과거 월(사람 검토 대기)은 retryReview 없이는 다시 호출하지 않는다.
 *   FAILED   — 원천 응답 실패. maxRetries까지 재시도한다.
 */

import { INCHEON_ALL_11_DISTRICTS, INCHEON_DISTRICT_NAMES, INCHEON_LEGACY_PRE_202607_CODES, INCHEON_REORG_EFFECTIVE_YM, INCHEON_SIDO } from '../region/incheon-ic1-readiness';
import { buildSyncCellLockKey, type DistributedLockStore } from './national-distributed-lock';
import type { NationalSyncRegionEntry } from './national-region-registry';
import type { SyncTaskCheckpoint } from './national-sync-queue';
import { isVerifiedCellStatus } from '../rent-verified-range';
import { coverageRecordOf, persistCellCoverage, type CellReport, type RecordCoverageFn } from './shared';
import { assessMolitQuotaHealth, type OperationLedgerSnapshot, type QuotaHealth } from './molit-quota-drift';

export type IncheonDataset = 'SALE' | 'RENT';
export type IncheonWave = 'wave1' | 'wave2';

export function checkIncheonApplyGate(input: {
  apply: boolean;
  wave: IncheonWave;
  env: Record<string, string | undefined>;
}): { ok: true } | { ok: false; reason: string } {
  const waveEnv = input.wave === 'wave1' ? 'IC1_WAVE1_APPLY_APPROVED' : 'IC1_WAVE2_APPLY_APPROVED';
  const missing: string[] = [];
  if (!input.apply) missing.push('--apply');
  if (input.env.ALLOW_PROD_DB_WRITE !== '1') missing.push('ALLOW_PROD_DB_WRITE=1');
  if (input.env[waveEnv] !== '1') missing.push(`${waveEnv}=1`);
  return missing.length === 0 ? { ok: true } : { ok: false, reason: `BLOCKED_FOR_APPLY: 누락 ${missing.join(', ')}` };
}

/** G8 공통 레지스트리에 끼워 넣을 인천 항목. 공개·자동수집·Cron 전부 꺼진 상태다. */
export function buildIncheonSyncRegistryEntries(): NationalSyncRegionEntry[] {
  const legacyByCode: Record<string, string[]> = {
    '28125': ['28110', '28140'],
    '28155': ['28110'],
    '28275': ['28260'],
    '28290': ['28260'],
  };
  return INCHEON_ALL_11_DISTRICTS.map((lawdCd) => ({
    sidoCode: INCHEON_SIDO.code,
    sidoName: INCHEON_SIDO.name,
    lawdCd,
    name: INCHEON_DISTRICT_NAMES[lawdCd],
    fullName: `${INCHEON_SIDO.name} ${INCHEON_DISTRICT_NAMES[lawdCd]}`,
    reorgHistory: legacyByCode[lawdCd]
      ? {
          effectiveYm: INCHEON_REORG_EFFECTIVE_YM,
          legacyCodes: legacyByCode[lawdCd],
          note: 'MOLIT가 과거 이력도 신코드로 제공한다. 구코드는 aptSeq 접두사에만 남는다.',
        }
      : null,
    collectSale: true,
    collectRent: true,
    publicEnabled: false,
    autoSyncEnabled: false,
    cronRegistered: false,
    lastSuccessAt: null,
    lastCollectedYm: null,
    errorState: { status: 'OK', retryCount: 0, lastError: null, nextRetryAt: null },
  }));
}

export interface IncheonCheckpointRecord {
  status: string;
  retryCount: number;
  maxRetries: number;
}

/** PrismaSyncTaskQueue + 단건 조회. */
export interface IncheonCheckpointStore {
  get(taskKey: string): Promise<IncheonCheckpointRecord | null>;
  enqueue(input: { dataset: IncheonDataset; lawdCd: string; dealYmd: string; priority: 'BACKFILL' }): Promise<void>;
  completeWithFencing(params: {
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    finalStatus: 'COMPLETE' | 'PARTIAL';
    checkpoint: SyncTaskCheckpoint;
  }): Promise<{ ok: true } | { ok: false; reason: string }>;
  failWithBackoff(params: {
    taskKey: string;
    lockKey: string;
    ownerId: string;
    fencingToken: number;
    nowMs: number;
    error: string;
  }): Promise<void>;
}

/** 실행 전 중앙 원장·제공자 잔여량 점검. 막히면 셀을 하나도 처리하지 않는다. */
export interface IncheonQuotaPreflight {
  snapshot: () => Promise<OperationLedgerSnapshot | null>;
  /** 제공자 값이 오래됐을 때 호출 1건으로 새 값을 받아 온다(중앙 예약을 거치므로 호출 상한에 포함). */
  refresh?: () => Promise<void>;
  plannedCalls: number;
  safetyMargin?: number;
  maxProviderAgeMs?: number;
}

/** 쓰기 직전 락을 잃은 것을 알리는 오류. 그 셀은 아무것도 쓰지 않았다. */
export class LockLostBeforeWriteError extends Error {
  constructor(readonly reason: string) {
    super(`LOCK_LOST_BEFORE_WRITE:${reason}`);
    this.name = 'LockLostBeforeWriteError';
  }
}

export interface IncheonCellContext {
  /** 거래 행을 쓰기 직전에 호출한다 — 락 소유권(owner·fencing token·만료)을 확인하고 임대를 TTL만큼 다시 늘린다. */
  beforeWrite: () => Promise<void>;
}

export interface IncheonRunnerDeps {
  quota?: IncheonQuotaPreflight;
  lockStore: DistributedLockStore;
  checkpoints: IncheonCheckpointStore;
  syncCell: (lawdCd: string, dealYmd: string, ctx: IncheonCellContext) => Promise<CellReport>;
  recordCoverage: RecordCoverageFn;
  /** 중앙 쿼터 브리지가 마지막으로 요청을 거절한 이유(없으면 null). */
  quotaRefusal: () => string | null;
  now: () => number;
  log: (line: string) => void;
}

export interface IncheonRunInput {
  dataset: IncheonDataset;
  cells: ReadonlyArray<{ lawdCd: string; dealYmd: string }>;
  /** KST 기준 진행 중인 달 'YYYYMM'. 이 달(과 이후)은 COMPLETE로 기록하지 않는다. */
  currentYm: string;
  runId: string;
  maxConsecutiveErrors?: number;
  lockTtlMs?: number;
  retryReview?: boolean;
}

export interface IncheonRunResult {
  runId: string;
  stopReason: string | null;
  processed: Array<{ lawdCd: string; dealYmd: string; status: string; inserted: number; updated: number; outcome: 'COMPLETE' | 'CURRENT_MONTH' | 'NEEDS_REVIEW' | 'FAILED' | 'STOPPED' }>;
  skippedComplete: number;
  skippedReview: number;
  skippedLocked: number;
  skippedRetryExhausted: number;
  coverageRecorded: number;
  quotaHealth: QuotaHealth | null;
}

export async function runIncheonBackfill(input: IncheonRunInput, deps: IncheonRunnerDeps): Promise<IncheonRunResult> {
  const allowed = new Set<string>(INCHEON_ALL_11_DISTRICTS);
  const retired = new Set<string>(INCHEON_LEGACY_PRE_202607_CODES);
  // 한 셀도 실행하기 전에 전부 검사한다.
  for (const c of input.cells) {
    if (retired.has(c.lawdCd)) throw new Error(`RETIRED_LAWDCD:${c.lawdCd}`);
    if (!allowed.has(c.lawdCd)) throw new Error(`OUT_OF_INCHEON_SCOPE:${c.lawdCd}`);
  }

  const maxErrors = input.maxConsecutiveErrors ?? 5;
  const ownerId = input.runId;
  const result: IncheonRunResult = {
    runId: input.runId,
    stopReason: null,
    processed: [],
    skippedComplete: 0,
    skippedReview: 0,
    skippedLocked: 0,
    skippedRetryExhausted: 0,
    coverageRecorded: 0,
    quotaHealth: null,
  };
  let consecutiveErrors = 0;

  if (deps.quota) {
    const assess = async () =>
      assessMolitQuotaHealth({
        snapshot: await deps.quota!.snapshot(),
        nowMs: deps.now(),
        plannedCalls: deps.quota!.plannedCalls,
        safetyMargin: deps.quota!.safetyMargin,
        maxProviderAgeMs: deps.quota!.maxProviderAgeMs,
      });
    let health = await assess();
    if (!health.ok && health.reasons.length === 1 && health.reasons[0] === 'PROVIDER_STALE' && deps.quota.refresh) {
      await deps.quota.refresh();
      health = await assess();
    }
    result.quotaHealth = health;
    if (!health.ok) {
      result.stopReason = `PREFLIGHT_BLOCKED:${health.reasons.join(',')}`;
      return result;
    }
  }

  for (const { lawdCd, dealYmd } of input.cells) {
    const taskKey = `${input.dataset}:${lawdCd}:${dealYmd}`;
    const isCurrent = dealYmd >= input.currentYm;
    const existing = await deps.checkpoints.get(taskKey);
    if (existing?.status === 'COMPLETE') {
      result.skippedComplete++;
      continue;
    }
    if (existing?.status === 'PARTIAL' && !isCurrent && !input.retryReview) {
      result.skippedReview++;
      continue;
    }
    if (existing?.status === 'FAILED' && existing.retryCount >= existing.maxRetries) {
      result.skippedRetryExhausted++;
      continue;
    }

    const lockKey = buildSyncCellLockKey(input.dataset, lawdCd, dealYmd);
    const acquired = await deps.lockStore.acquire({ lockKey, ownerId, ttlMs: input.lockTtlMs ?? 5 * 60_000, nowMs: deps.now() });
    if (!acquired.ok) {
      result.skippedLocked++;
      continue;
    }
    const fence = { lockKey, ownerId, fencingToken: acquired.lock.fencingToken };
    const release = () => deps.lockStore.release(fence);
    const push = (report: CellReport | null, outcome: IncheonRunResult['processed'][number]['outcome']) =>
      result.processed.push({ lawdCd, dealYmd, status: report?.status ?? 'ERROR', inserted: report?.inserted ?? 0, updated: report?.updated ?? 0, outcome });

    await deps.checkpoints.enqueue({ dataset: input.dataset, lawdCd, dealYmd, priority: 'BACKFILL' });

    let report: CellReport | null = null;
    let error: string | null = null;
    let lockLost: string | null = null;
    const ttlMs = input.lockTtlMs ?? 5 * 60_000;
    const ctx: IncheonCellContext = {
      beforeWrite: async () => {
        const renewed = await deps.lockStore.renew({ ...fence, ttlMs, nowMs: deps.now() });
        if (!renewed.ok) throw new LockLostBeforeWriteError(renewed.reason);
      },
    };
    try {
      report = await deps.syncCell(lawdCd, dealYmd, ctx);
    } catch (e) {
      if (e instanceof LockLostBeforeWriteError) lockLost = e.reason;
      error = e instanceof Error ? e.message : String(e);
    }
    if (lockLost) {
      // 락을 잃었으면 이 셀은 쓰지 않았다. 재시도 횟수를 올리지 않고(원천 실패가 아님) 셀을 PENDING으로 두고 멈춘다.
      await release();
      push(null, 'STOPPED');
      result.stopReason = `LOCK_LOST_BEFORE_WRITE:${lockLost}`;
      break;
    }

    const verified = report != null && isVerifiedCellStatus(report.status);
    const refusal = deps.quotaRefusal();
    if (report && (report.quotaReserveReached || report.deadlineReached || (refusal && !verified))) {
      await release();
      push(report, 'STOPPED');
      result.stopReason = `QUOTA_STOP:${refusal ?? 'QUOTA_RESERVE_REACHED'}`;
      break;
    }

    if (!report || !verified) {
      await deps.checkpoints.failWithBackoff({ ...fence, taskKey, nowMs: deps.now(), error: error ?? `CELL_${report?.status}` });
      push(report, 'FAILED');
      deps.log(`FAILED ${taskKey} ${error ?? report?.status}`);
      if (++consecutiveErrors >= maxErrors) {
        result.stopReason = 'MAX_CONSECUTIVE_ERRORS';
        break;
      }
      continue;
    }
    consecutiveErrors = 0;

    const fencing = await deps.lockStore.verifyFencing({ ...fence, nowMs: deps.now() });
    if (!fencing.ok) {
      push(report, 'STOPPED');
      result.stopReason = `LOCK_LOST:${fencing.reason}`;
      break;
    }

    const needsReview = report.reviewCandidates > 0;
    const outcome = needsReview ? 'NEEDS_REVIEW' : isCurrent ? 'CURRENT_MONTH' : 'COMPLETE';
    if (outcome === 'COMPLETE') {
      const persisted = await persistCellCoverage(deps.recordCoverage, 'apply', input.dataset, input.runId, coverageRecordOf(report));
      if (!persisted.ok) {
        await release();
        push(report, 'STOPPED');
        result.stopReason = 'COVERAGE_PERSIST_FAILED';
        break;
      }
      result.coverageRecorded += persisted.recorded;
    }

    const committed = await deps.checkpoints.completeWithFencing({
      ...fence,
      taskKey,
      nowMs: deps.now(),
      finalStatus: outcome === 'COMPLETE' ? 'COMPLETE' : 'PARTIAL',
      checkpoint: { lastPage: Math.max(1, Math.ceil(report.fetched / 1000)), fetched: report.fetched, inserted: report.inserted, updated: report.updated },
    });
    push(report, outcome);
    if (!committed.ok) {
      result.stopReason = `CHECKPOINT_REJECTED:${committed.reason}`;
      break;
    }
  }

  return result;
}
