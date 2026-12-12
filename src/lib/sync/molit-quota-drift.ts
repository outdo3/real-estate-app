/**
 * MOLIT_QUOTA_DRIFT_V1 — 중앙 원장과 제공자 잔여량(x-ratelimit-remaining)의 불일치 감지·백필 사전 점검. 순수 함수.
 *
 * 배경(2026-12-12): APT_SALE 원장 consumed 993 대비 제공자 사용량 7,462 — 원장 밖 호출 약 6,469회.
 * 출처를 모르는 호출이 같은 키를 쓰는 동안에는 "원장이 맞다"고 가정할 수 없다. 그래서 백필 실행 전에
 * 제공자가 직접 알려 준 잔여량(권위 있는 값)을 기준으로 여유분을 판정한다.
 *
 * 원칙:
 *   - 불일치(offLedgerCalls)는 **보고**한다. 지어내거나 숨기지 않는다.
 *   - 실행 허용 여부는 불일치의 크기가 아니라 (1) 당일 리셋 확인, (2) 제공자 값의 신선도,
 *     (3) 보호 예산을 지킨 뒤 남는 여유, (4) 지금도 원장 밖 소비가 진행 중인지로 정한다.
 */

export interface OperationLedgerSnapshot {
  kstDate: string;
  operationKey: string;
  dailyLimit: number;
  cronReserve: number;
  reservedCalls: number;
  consumedCalls: number;
  uncertainCalls: number;
  providerRemaining: number | null;
  providerReportedAtMs: number | null;
  providerResetConfirmed: boolean;
}

export type QuotaHealthReason =
  | 'NO_LEDGER'
  | 'PROVIDER_RESET_UNCONFIRMED'
  | 'PROVIDER_REMAINING_UNKNOWN'
  | 'PROVIDER_STALE'
  | 'LOW_HEADROOM'
  | 'OFF_LEDGER_DRAIN_ACTIVE';

export interface QuotaObservation {
  providerRemaining: number;
  ledgerUsed: number;
  atMs: number;
}

export interface QuotaHealthInput {
  snapshot: OperationLedgerSnapshot | null;
  nowMs: number;
  /** 이번 실행이 쓸 최대 호출 수(재시도 포함 상한). */
  plannedCalls: number;
  /** 보호 예산 위에 추가로 요구하는 여유. 기본 500. */
  safetyMargin?: number;
  /** 제공자 관측값의 최대 허용 나이. 기본 30분. */
  maxProviderAgeMs?: number;
  /** 같은 날 이전 표본 — 있으면 원장 밖 소비 속도를 추정한다. */
  previous?: QuotaObservation | null;
  /** 원장 밖 소비가 이어진다고 보고 내다볼 시간. 기본 1시간. */
  lookaheadHours?: number;
}

export interface QuotaHealth {
  ok: boolean;
  reasons: QuotaHealthReason[];
  /** min(원장 잔여, 제공자 잔여) − 보호 예산. 판정 불가면 null. */
  headroom: number | null;
  providerAgeMs: number | null;
  /** (한도 − 제공자 잔여) − (consumed + uncertain + reserved). 양수 = 원장 밖 사용, 음수 = 원장 과다 집계. */
  offLedgerCalls: number | null;
  /** 이전 표본과 비교한 원장 밖 소비 속도(회/시간). 표본이 없으면 null. */
  offLedgerRatePerHour: number | null;
}

export const DEFAULT_QUOTA_SAFETY_MARGIN = 500;
export const DEFAULT_MAX_PROVIDER_AGE_MS = 30 * 60_000;

export function assessMolitQuotaHealth(input: QuotaHealthInput): QuotaHealth {
  const margin = input.safetyMargin ?? DEFAULT_QUOTA_SAFETY_MARGIN;
  const maxAge = input.maxProviderAgeMs ?? DEFAULT_MAX_PROVIDER_AGE_MS;
  const s = input.snapshot;
  const base: QuotaHealth = { ok: false, reasons: [], headroom: null, providerAgeMs: null, offLedgerCalls: null, offLedgerRatePerHour: null };
  if (!s) return { ...base, reasons: ['NO_LEDGER'] };

  const reasons: QuotaHealthReason[] = [];
  if (!s.providerResetConfirmed) reasons.push('PROVIDER_RESET_UNCONFIRMED');
  if (s.providerRemaining == null || s.providerReportedAtMs == null) {
    return { ...base, reasons: [...reasons, 'PROVIDER_REMAINING_UNKNOWN'] };
  }

  const ledgerUsed = s.consumedCalls + s.uncertainCalls + s.reservedCalls;
  const internalRemaining = Math.max(0, s.dailyLimit - ledgerUsed);
  const effective = Math.min(internalRemaining, s.providerRemaining);
  const headroom = effective - s.cronReserve;
  const providerAgeMs = Math.max(0, input.nowMs - s.providerReportedAtMs);
  const offLedgerCalls = s.dailyLimit - s.providerRemaining - ledgerUsed;

  let offLedgerRatePerHour: number | null = null;
  if (input.previous && input.nowMs > input.previous.atMs) {
    const hours = (input.nowMs - input.previous.atMs) / 3_600_000;
    const providerUsedDelta = input.previous.providerRemaining - s.providerRemaining;
    const ledgerDelta = ledgerUsed - input.previous.ledgerUsed;
    offLedgerRatePerHour = Math.max(0, (providerUsedDelta - ledgerDelta) / hours);
  }

  if (providerAgeMs > maxAge) reasons.push('PROVIDER_STALE');
  if (headroom < input.plannedCalls + margin) reasons.push('LOW_HEADROOM');
  if (offLedgerRatePerHour != null) {
    const projected = offLedgerRatePerHour * (input.lookaheadHours ?? 1);
    if (headroom - input.plannedCalls - projected < 0) reasons.push('OFF_LEDGER_DRAIN_ACTIVE');
  }

  return { ok: reasons.length === 0, reasons, headroom, providerAgeMs, offLedgerCalls, offLedgerRatePerHour };
}

/**
 * 오퍼레이션 원장에 저장할 제공자 잔여량을 정한다. undefined = 갱신하지 않는다.
 *
 * 예전에는 하루 중 본 값의 **최솟값**을 보존했다(min-merge). 2026-12-12 APT_SALE에서 09:46 KST에 저장된 2,538이
 * 10:53 KST 실제 제공자 값 8,967과 어긋났고, 그 낮은 값이 하루 종일 원장에 남아 "원장 밖 6,469회"로 보였다.
 * 제공자가 가장 최근에 한 말이 권위 있는 값이므로, 더 새로운 응답이면 그 값으로 덮어쓴다.
 * 역순 도착(더 오래된 응답)은 기존처럼 무시한다.
 */
export function nextOperationProviderRemaining(
  previous: { reportedAtMs: number | null },
  next: { remaining: number | null; nowMs: number }
): number | undefined {
  if (next.remaining == null) return undefined;
  if (previous.reportedAtMs != null && next.nowMs < previous.reportedAtMs) return undefined;
  return next.remaining;
}
