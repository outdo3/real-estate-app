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

/**
 * G8.6 — Vercel Preview는 운영과 같은 MOLIT 키를 받지만 브리지 모드는 Production에만 설정돼 있다(LEGACY).
 * 그러면 Preview의 라이브 조회는 중앙 원장에 남지 않고 운영 일일 한도만 소비한다.
 * 계측되지 않는 Preview 호출은 기본 차단하고, 의도한 QA만 MOLIT_PREVIEW_LIVE_ALLOWED=1 로 연다.
 * (Production·로컬 CLI·테스트는 영향 없음 — VERCEL_ENV가 'preview'일 때만 해당)
 */
let warnedBadMode = false;

export function isUnmeteredPreview(env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL_ENV === 'preview' && env.MOLIT_PREVIEW_LIVE_ALLOWED !== '1';
}

/** 값이 있는데 인식되지 않는 모드(오타 등)면 그 값을 돌려준다. 조용히 LEGACY로 떨어지는 것을 드러내기 위함. */
export function unrecognizedBridgeMode(env: Record<string, string | undefined> = process.env): string | null {
  const raw = (env.MOLIT_QUOTA_BRIDGE_MODE ?? '').trim().toUpperCase();
  return raw === '' || raw === 'LEGACY' || raw === 'OBSERVE' || raw === 'CENTRAL_RESERVE' ? null : raw;
}

export function resolveMolitQuotaBridgeMode(
  env: Record<string, string | undefined> = process.env
): MolitQuotaBridgeMode {
  const bad = unrecognizedBridgeMode(env);
  if (bad && !warnedBadMode) {
    warnedBadMode = true;
    console.warn(`[molit-bridge] MOLIT_QUOTA_BRIDGE_MODE="${bad}" 는 알 수 없는 값이라 LEGACY(무계측)로 동작한다`);
  }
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

/**
 * 백필 CLI 전용 옵션. fetcher는 priority를 'CRON'으로 고정해 넘기므로, 백필 프로세스는 여기서 덮어써야
 * Cron 예약분(2,000)을 보호받는다. 운영 route는 이 옵션을 쓰지 않는다.
 */
export interface MolitQuotaBridgeOptions {
  priorityOverride?: QuotaPriority;
  requireProviderResetForBackfill?: boolean;
  /** 이 프로세스가 보낼 수 있는 HTTP 요청 상한(재시도 포함). */
  maxRequests?: number;
  /** 테스트용 환경 주입. 기본 process.env. */
  env?: Record<string, string | undefined>;
}

export class MolitCentralQuotaBridge {
  private activeKeys = new Set<string>();
  /** 통과시킨 HTTP 요청 수(재시도 포함). */
  requestCount = 0;
  /** 마지막으로 요청을 거절한 이유 — 호출부가 "시간 한도"와 "쿼터 거절"을 구분하게 한다. */
  lastRefusal: string | null = null;

  constructor(
    private readonly quotaStore: PrismaMolitQuotaStore | null,
    private readonly modeProvider: () => MolitQuotaBridgeMode = () => resolveMolitQuotaBridgeMode(),
    private readonly options: MolitQuotaBridgeOptions = {}
  ) {}

  private refuse(mode: MolitQuotaBridgeMode, reason: string): BeforeHttpRequestResult {
    this.lastRefusal = reason;
    return { proceed: false, mode, reason };
  }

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

    if (this.options.maxRequests != null && this.requestCount >= this.options.maxRequests) {
      return this.refuse(mode, 'RUN_CALL_CAP_REACHED');
    }

    if (mode === 'LEGACY') {
      if (isUnmeteredPreview(this.options.env ?? process.env)) {
        return this.refuse(mode, 'UNMETERED_PREVIEW_BLOCKED');
      }
      this.requestCount++;
      return { proceed: true, mode, token: null };
    }

    if (mode === 'OBSERVE') {
      this.requestCount++;
      return {
        proceed: true,
        mode,
        token: { kstDate: kstDateOf(nowMs), operationKey, requestKey: params.requestKey, finalized: false },
      };
    }

    // CENTRAL_RESERVE: DB 장애 시에도 fail-closed (예산 확인 없이 HTTP 호출 금지)
    if (!this.quotaStore) {
      return this.refuse(mode, 'QUOTA_DB_UNAVAILABLE');
    }

    if (params.requestKey && this.activeKeys.has(params.requestKey)) {
      return this.refuse(mode, 'DUPLICATE_REQUEST_RESERVATION');
    }

    try {
      const res = await this.quotaStore.reserveAtomic({
        priority: this.options.priorityOverride ?? params.priority,
        calls: 1,
        nowMs,
        operationKey,
        requireProviderResetForBackfill:
          this.options.requireProviderResetForBackfill ?? params.requireProviderResetForBackfill,
      });
      if (!res.ok) {
        return this.refuse(mode, res.reason);
      }
      this.requestCount++;
      if (params.requestKey) this.activeKeys.add(params.requestKey);
      return {
        proceed: true,
        mode,
        token: { kstDate: res.kstDate, operationKey, requestKey: params.requestKey, finalized: false },
      };
    } catch {
      return this.refuse(mode, 'QUOTA_DB_ERROR');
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
let processBridge: MolitCentralQuotaBridge | null = null;

/** 현재 프로세스의 fetcher가 쓸 브리지를 바꾼다(백필 CLI 전용). null이면 환경변수 기반 기본 동작. */
export function setProcessMolitQuotaBridge(bridge: MolitCentralQuotaBridge | null): void {
  processBridge = bridge;
}

/**
 * 런타임 공용 브리지 인스턴스를 반환한다.
 * LEGACY 모드(기본)에서는 Prisma를 초기화하지 않고 0-overhead 통과 객체를 반환한다.
 */
export async function getDefaultMolitQuotaBridge(): Promise<MolitCentralQuotaBridge> {
  if (processBridge) return processBridge;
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
