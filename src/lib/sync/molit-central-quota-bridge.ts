/**
 * MOLIT_CENTRAL_QUOTA_BRIDGE_V1 — 기존 23개 Cron과 중앙 DB 쿼터 원장(DailyMolitQuotaLedger) 간의 3모드 안전 브리지.
 *
 * 모드:
 * - LEGACY (운영 기본값): 기존 인메모리 동작 100% 유지, 중앙 DB 호출 0건.
 * - OBSERVE (관측 전용): 기존 요청 성공/실패 흐름을 변경하지 않고 실제 HTTP 호출량·헤더만 중앙 원장에 기록.
 * - CENTRAL_RESERVE (중앙 예약): 실제 HTTP 요청 직전 DB 원자적 예약 필수, DB 장애 시 fail-closed(호출 금지).
 */

import { kstDateOf } from './molit-quota-guard';
import { PrismaMolitQuotaStore, type CallOutcome, type MolitOperationKey } from './national-prisma-stores';
import type { QuotaPriority } from './national-quota-manager';

export type MolitQuotaBridgeMode = 'LEGACY' | 'OBSERVE' | 'CENTRAL_RESERVE';

export function resolveMolitQuotaBridgeMode(
  env: Record<string, string | undefined> = process.env
): MolitQuotaBridgeMode {
  const raw = (env.MOLIT_QUOTA_BRIDGE_MODE ?? '').trim().toUpperCase();
  if (raw === 'OBSERVE') return 'OBSERVE';
  if (raw === 'CENTRAL_RESERVE') return 'CENTRAL_RESERVE';
  return 'LEGACY';
}

export interface BridgeReservationToken {
  kstDate: string;
  operationKey: MolitOperationKey;
  requestKey?: string;
  finalized: boolean;
}

export type BeforeHttpRequestResult =
  | { proceed: true; mode: MolitQuotaBridgeMode; token: BridgeReservationToken | null }
  | { proceed: false; mode: MolitQuotaBridgeMode; reason: string };

export class MolitCentralQuotaBridge {
  private activeKeys = new Set<string>();

  constructor(
    private readonly quotaStore: PrismaMolitQuotaStore | null,
    private readonly modeProvider: () => MolitQuotaBridgeMode = () => resolveMolitQuotaBridgeMode()
  ) {}

  async beforeHttpRequest(params: {
    priority: QuotaPriority;
    operationKey?: MolitOperationKey;
    nowMs?: number;
    requireProviderResetForBackfill?: boolean;
    requestKey?: string;
  }): Promise<BeforeHttpRequestResult> {
    const mode = this.modeProvider();
    const nowMs = params.nowMs ?? Date.now();
    const operationKey: MolitOperationKey = params.operationKey ?? 'GENERAL';

    if (mode === 'LEGACY') {
      return { proceed: true, mode, token: null };
    }

    if (mode === 'OBSERVE') {
      return {
        proceed: true,
        mode,
        token: { kstDate: kstDateOf(nowMs), operationKey, requestKey: params.requestKey, finalized: false },
      };
    }

    // CENTRAL_RESERVE: DB 장애 시에도 fail-closed (예산 확인 없이 HTTP 호출 금지)
    if (!this.quotaStore) {
      return { proceed: false, mode, reason: 'QUOTA_DB_UNAVAILABLE' };
    }

    if (params.requestKey && this.activeKeys.has(params.requestKey)) {
      return { proceed: false, mode, reason: 'DUPLICATE_REQUEST_RESERVATION' };
    }

    try {
      const res = await this.quotaStore.reserveAtomic({
        priority: params.priority,
        calls: 1,
        nowMs,
        operationKey,
        requireProviderResetForBackfill: params.requireProviderResetForBackfill,
      });
      if (!res.ok) {
        return { proceed: false, mode, reason: res.reason };
      }
      if (params.requestKey) this.activeKeys.add(params.requestKey);
      return {
        proceed: true,
        mode,
        token: { kstDate: res.kstDate, operationKey, requestKey: params.requestKey, finalized: false },
      };
    } catch {
      return { proceed: false, mode, reason: 'QUOTA_DB_ERROR' };
    }
  }

  async afterHttpResponse(params: {
    mode: MolitQuotaBridgeMode;
    token: BridgeReservationToken | null;
    status: number;
    rateLimitRemaining?: string | number | null;
    nowMs?: number;
  }): Promise<void> {
    if (params.mode === 'LEGACY' || !params.token || params.token.finalized) return;
    if (!this.quotaStore) return;

    const nowMs = params.nowMs ?? Date.now();
    const parsedRemaining =
      params.rateLimitRemaining != null &&
      params.rateLimitRemaining !== '' &&
      Number.isFinite(Number(params.rateLimitRemaining))
        ? Number(params.rateLimitRemaining)
        : null;

    const outcome: CallOutcome =
      params.status === 429 ? 'HTTP_429' : params.status >= 500 ? 'HTTP_5XX' : 'SUCCESS';

    params.token.finalized = true;
    if (params.token.requestKey) this.activeKeys.delete(params.token.requestKey);

    try {
      await this.quotaStore.finalizeCallOutcome({
        kstDate: params.token.kstDate,
        calls: 1,
        outcome,
        operationKey: params.token.operationKey,
        providerRemaining: parsedRemaining,
        nowMs,
      });
    } catch {
      // OBSERVE 모드에서는 기존 Cron 동작 보호, CENTRAL_RESERVE는 이미 예약 차감 완료 상태 유지
    }
  }

  async afterHttpError(params: {
    mode: MolitQuotaBridgeMode;
    token: BridgeReservationToken | null;
    isTimeout: boolean;
    nowMs?: number;
  }): Promise<void> {
    if (params.mode === 'LEGACY' || !params.token || params.token.finalized) return;
    if (!this.quotaStore) return;

    const nowMs = params.nowMs ?? Date.now();
    params.token.finalized = true;
    if (params.token.requestKey) this.activeKeys.delete(params.token.requestKey);

    try {
      await this.quotaStore.finalizeCallOutcome({
        kstDate: params.token.kstDate,
        calls: 1,
        outcome: params.isTimeout ? 'TIMEOUT_UNCERTAIN' : 'HTTP_5XX',
        operationKey: params.token.operationKey,
        nowMs,
      });
    } catch {
      // ignore in observe / keep reserved in central reserve
    }
  }
}

let defaultBridge: MolitCentralQuotaBridge | null = null;

/**
 * 런타임 공용 브리지 인스턴스를 반환한다.
 * LEGACY 모드(기본)에서는 Prisma를 초기화하지 않고 0-overhead 통과 객체를 반환한다.
 */
export async function getDefaultMolitQuotaBridge(): Promise<MolitCentralQuotaBridge> {
  const mode = resolveMolitQuotaBridgeMode();
  if (mode === 'LEGACY') {
    return new MolitCentralQuotaBridge(null, () => 'LEGACY');
  }
  if (!defaultBridge) {
    const { prisma } = await import('../prisma');
    defaultBridge = new MolitCentralQuotaBridge(new PrismaMolitQuotaStore(prisma));
  }
  return defaultBridge;
}
