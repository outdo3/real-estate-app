import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessMolitQuotaHealth, type OperationLedgerSnapshot } from './molit-quota-drift';

const NOW = Date.parse('2026-12-12T02:00:00Z');

function snap(over: Partial<OperationLedgerSnapshot> = {}): OperationLedgerSnapshot {
  return {
    kstDate: '2026-12-12', operationKey: 'APT_SALE', dailyLimit: 10_000, cronReserve: 2_000,
    reservedCalls: 0, consumedCalls: 993, uncertainCalls: 0,
    providerRemaining: 2_538, providerReportedAtMs: NOW - 60_000, providerResetConfirmed: true, ...over,
  };
}

test('2026-12-12 실측: 원장 밖 6,469회는 보고하되, 여유가 충분하고 신선하면 막지 않는다', () => {
  const h = assessMolitQuotaHealth({ snapshot: snap(), nowMs: NOW, plannedCalls: 5, safetyMargin: 500 });
  assert.equal(h.offLedgerCalls, 6_469);
  assert.equal(h.headroom, 538);
  assert.equal(h.ok, true);
});

test('여유가 계획 호출 + 안전 여유보다 작으면 막는다', () => {
  const h = assessMolitQuotaHealth({ snapshot: snap({ providerRemaining: 2_400 }), nowMs: NOW, plannedCalls: 5, safetyMargin: 500 });
  assert.equal(h.ok, false);
  assert.deepEqual(h.reasons, ['LOW_HEADROOM']);
});

test('제공자 값이 오래됐거나 없거나 리셋 미확인이면 막는다', () => {
  const stale = assessMolitQuotaHealth({ snapshot: snap({ providerReportedAtMs: NOW - 31 * 60_000 }), nowMs: NOW, plannedCalls: 5 });
  assert.ok(stale.reasons.includes('PROVIDER_STALE'));
  const unknown = assessMolitQuotaHealth({ snapshot: snap({ providerRemaining: null, providerReportedAtMs: null }), nowMs: NOW, plannedCalls: 5 });
  assert.ok(unknown.reasons.includes('PROVIDER_REMAINING_UNKNOWN'));
  const reset = assessMolitQuotaHealth({ snapshot: snap({ providerResetConfirmed: false }), nowMs: NOW, plannedCalls: 5 });
  assert.ok(reset.reasons.includes('PROVIDER_RESET_UNCONFIRMED'));
  assert.deepEqual(assessMolitQuotaHealth({ snapshot: null, nowMs: NOW, plannedCalls: 5 }).reasons, ['NO_LEDGER']);
});

test('원장 밖 소비가 지금도 빠르게 진행 중이면 여유가 있어도 막는다', () => {
  const previous = { providerRemaining: 3_600, ledgerUsed: 993, atMs: NOW - 3_600_000 };
  const h = assessMolitQuotaHealth({ snapshot: snap(), nowMs: NOW, plannedCalls: 5, previous });
  assert.equal(Math.round(h.offLedgerRatePerHour ?? -1), 1_062);
  assert.ok(h.reasons.includes('OFF_LEDGER_DRAIN_ACTIVE'));
  const calm = assessMolitQuotaHealth({ snapshot: snap(), nowMs: NOW, plannedCalls: 5, previous: { providerRemaining: 2_540, ledgerUsed: 993, atMs: NOW - 3_600_000 } });
  assert.equal(calm.ok, true);
});

test('원장이 과다 집계(캐시 적중 등)이면 음수 불일치로 보고한다', () => {
  const h = assessMolitQuotaHealth({ snapshot: snap({ consumedCalls: 4_000, providerRemaining: 7_000 }), nowMs: NOW, plannedCalls: 5 });
  assert.equal(h.offLedgerCalls, -1_000);
});

import { nextOperationProviderRemaining } from './molit-quota-drift';

test('오퍼레이션 잔여량은 최솟값이 아니라 더 새로운 제공자 응답을 따른다(리셋·이상 저값에서 회복)', () => {
  assert.equal(nextOperationProviderRemaining({ reportedAtMs: 1_000 }, { remaining: 8_967, nowMs: 2_000 }), 8_967);
  assert.equal(nextOperationProviderRemaining({ reportedAtMs: null }, { remaining: 9_981, nowMs: 2_000 }), 9_981);
  // 역순 도착·값 없음은 갱신하지 않는다
  assert.equal(nextOperationProviderRemaining({ reportedAtMs: 5_000 }, { remaining: 100, nowMs: 4_000 }), undefined);
  assert.equal(nextOperationProviderRemaining({ reportedAtMs: 1_000 }, { remaining: null, nowMs: 2_000 }), undefined);
});
