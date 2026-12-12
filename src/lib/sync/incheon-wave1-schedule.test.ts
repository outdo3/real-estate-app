import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildWave1Schedule,
  computeDailyBackfillBudget,
  computeWave1Remaining,
  estimateCalls,
} from './incheon-wave1-schedule';

const none = new Set<string>();

test('Wave 1 남은 셀: 완료된 셀(28177/202611 매매)을 빼고 7구 × 252개월 매매 + 24개월 전월세를 센다', () => {
  const all = computeWave1Remaining({ asOfYm: '202612', completed: { sale: none, rent: none } });
  assert.equal(all.sale.length, 7 * 252);
  assert.equal(all.rent.length, 7 * 24);
  const rem = computeWave1Remaining({ asOfYm: '202612', completed: { sale: new Set(['28177:202611']), rent: none } });
  assert.equal(rem.sale.length, 7 * 252 - 1);
  assert.ok(!rem.sale.some((c) => c.lawdCd === '28177' && c.dealYmd === '202611'));
  assert.equal(rem.sale[0].dealYmd, '202612'); // 최신 월부터
  assert.ok(rem.sale.every((c) => ['28177', '28185', '28200', '28237', '28245', '28710', '28720'].includes(c.lawdCd)));
});

test('일일 상한: 제공자 잔여에서 보호 예산·여유·남은 Cron을 빼고 절반만 쓴다', () => {
  assert.deepEqual(computeDailyBackfillBudget({ providerRemaining: 8_960 }), { usable: 6_460, dailyCap: 3_000, reasons: [] });
  assert.equal(computeDailyBackfillBudget({ providerRemaining: 5_000 }).dailyCap, 1_250);
  assert.equal(computeDailyBackfillBudget({ providerRemaining: 5_000, remainingCronForecast: 1_000 }).dailyCap, 750);
  const none0 = computeDailyBackfillBudget({ providerRemaining: 2_400 });
  assert.equal(none0.dailyCap, 0);
  assert.deepEqual(none0.reasons, ['NO_USABLE_BUDGET']);
  assert.equal(computeDailyBackfillBudget({ providerRemaining: 100 }).usable, 0);
});

test('배치 계획: 월 단위로 묶고 배치·일일 상한을 넘지 않으며 셀을 빠뜨리거나 겹치지 않는다', () => {
  const rem = computeWave1Remaining({ asOfYm: '202612', completed: { sale: new Set(['28177:202611']), rent: none } });
  const plan = buildWave1Schedule({ remaining: rem, dailyCapSale: 1_250, dailyCapRent: 400, batchCap: 450 });
  const batches = plan.days.flatMap((d) => d.batches);
  assert.ok(batches.every((b) => b.estCalls <= 450));
  assert.ok(plan.days.every((d) => d.estCalls <= (d.dataset === 'SALE' ? 1_250 : 400)));
  assert.equal(batches.filter((b) => b.dataset === 'SALE').reduce((a, b) => a + b.cells, 0), 7 * 252 - 1);
  assert.equal(batches.filter((b) => b.dataset === 'RENT').reduce((a, b) => a + b.cells, 0), 7 * 24);
  assert.equal(new Set(batches.map((b) => b.id)).size, batches.length);
  // 순서: 최근 매매 → 전월세 → 과거 매매
  const firstSale = plan.days.find((d) => d.dataset === 'SALE')!.batches[0];
  assert.equal(firstSale.label, '최근 매매');
  assert.equal(firstSale.toYm, '202612');
  assert.equal(plan.totals.saleCalls, estimateCalls('SALE', 7 * 252 - 1));
  assert.equal(plan.totals.rentCalls, estimateCalls('RENT', 168));
});

test('배치 계획: 남은 셀이 없으면 빈 계획이다', () => {
  const plan = buildWave1Schedule({ remaining: { sale: [], rent: [] }, dailyCapSale: 1000, dailyCapRent: 400 });
  assert.deepEqual(plan.days, []);
  assert.equal(plan.totals.batches, 0);
});
