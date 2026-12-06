/**
 * NATIONAL_QUOTA_MANAGER_V1 — MOLIT 무료 API 쿼터 중앙 관리 모듈.
 *
 * 원칙:
 * 1. 일일 무료 한도(10,000회) 중 기존 운영 Cron 보호 예약량(2,000회)을 항상 우선 확보한다.
 * 2. KST 날짜(YYYY-MM-DD) 기준으로 일일 초기화 및 호출량을 기록한다.
 * 3. API 응답 헤더(x-ratelimit-remaining)와 내부 예약 원장이 다를 경우 더 보수적인(작은) 한도를 채택한다.
 * 4. 429/5xx 응답 시 안전 중단 및 재시도 백오프를 적용한다.
 */

import { CRON_MOLIT_QUOTA_RESERVE, kstDateOf } from './molit-quota-guard';

export type QuotaPriority = 'CRON' | 'BACKFILL';

export interface DailyQuotaState {
  kstDate: string;
  dailyLimit: number;
  cronReserve: number;
  usedCalls: number;
  cronCallsUsed: number;
  backfillCallsUsed: number;
  providerReportedRemaining: number | null;
  providerReportedAtMs: number | null;
}

export type QuotaReserveResult =
  | {
      ok: true;
      effectiveRemainingAfter: number;
      state: DailyQuotaState;
    }
  | {
      ok: false;
      reason: 'QUOTA_EXHAUSTED' | 'QUOTA_RESERVE_PROTECTED';
      effectiveRemaining: number;
      state: DailyQuotaState;
    };

export class CentralMolitQuotaManager {
  private states = new Map<string, DailyQuotaState>();

  constructor(
    private readonly dailyLimit: number = 10_000,
    private readonly cronReserve: number = CRON_MOLIT_QUOTA_RESERVE
  ) {}

  getOrCreateDay(nowMs: number): DailyQuotaState {
    const kstDate = kstDateOf(nowMs);
    let state = this.states.get(kstDate);
    if (!state) {
      state = {
        kstDate,
        dailyLimit: this.dailyLimit,
        cronReserve: this.cronReserve,
        usedCalls: 0,
        cronCallsUsed: 0,
        backfillCallsUsed: 0,
        providerReportedRemaining: null,
        providerReportedAtMs: null,
      };
      this.states.set(kstDate, state);
    }
    return state;
  }

  /** 내부 계산 잔여량과 외부 헤더 실측 잔여량 중 더 보수적인(작은) 값을 반환한다. */
  getEffectiveRemaining(nowMs: number): number {
    const state = this.getOrCreateDay(nowMs);
    const internalRemaining = Math.max(0, state.dailyLimit - state.usedCalls);
    if (state.providerReportedRemaining == null) {
      return internalRemaining;
    }
    return Math.max(0, Math.min(internalRemaining, state.providerReportedRemaining));
  }

  /** 외부 API 응답 헤더(x-ratelimit-remaining)를 반영해 원장을 보수적으로 동기화한다. */
  reconcileProviderHeader(params: { providerRemaining: number | null; nowMs: number }): DailyQuotaState {
    const state = this.getOrCreateDay(params.nowMs);
    if (params.providerRemaining != null && Number.isFinite(params.providerRemaining)) {
      state.providerReportedRemaining = Math.max(0, Math.floor(params.providerRemaining));
      state.providerReportedAtMs = params.nowMs;
    }
    return { ...state };
  }

  /**
   * 원자적 호출량 예약:
   * - BACKFILL: 예약 후에도 최소 `cronReserve`(2,000회)가 남을 때만 허용
   * - CRON: `effectiveRemaining >= calls`이면 허용 (운영 Cron 우선 배정)
   */
  reserve(params: { priority: QuotaPriority; calls: number; nowMs: number }): QuotaReserveResult {
    const state = this.getOrCreateDay(params.nowMs);
    const effective = this.getEffectiveRemaining(params.nowMs);
    const calls = Math.max(1, Math.floor(params.calls));

    if (effective < calls) {
      return {
        ok: false,
        reason: 'QUOTA_EXHAUSTED',
        effectiveRemaining: effective,
        state: { ...state },
      };
    }

    if (params.priority === 'BACKFILL' && effective - calls < state.cronReserve) {
      return {
        ok: false,
        reason: 'QUOTA_RESERVE_PROTECTED',
        effectiveRemaining: effective,
        state: { ...state },
      };
    }

    state.usedCalls += calls;
    if (params.priority === 'CRON') state.cronCallsUsed += calls;
    else state.backfillCallsUsed += calls;

    if (state.providerReportedRemaining != null) {
      state.providerReportedRemaining = Math.max(0, state.providerReportedRemaining - calls);
    }

    return {
      ok: true,
      effectiveRemainingAfter: this.getEffectiveRemaining(params.nowMs),
      state: { ...state },
    };
  }

  /** HTTP 429 / 5xx 응답 분류 및 안전 중단/백오프 판정. */
  classifyHttpFailure(status: number): {
    retryable: boolean;
    stopRun: boolean;
    reason: 'RATE_LIMITED_429' | 'UPSTREAM_5XX' | 'CLIENT_4XX';
  } {
    if (status === 429) {
      return { retryable: true, stopRun: true, reason: 'RATE_LIMITED_429' };
    }
    if (status >= 500) {
      return { retryable: true, stopRun: false, reason: 'UPSTREAM_5XX' };
    }
    return { retryable: false, stopRun: false, reason: 'CLIENT_4XX' };
  }
}
