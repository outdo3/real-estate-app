import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildIncheonSyncRegistryEntries,
  checkIncheonApplyGate,
  runIncheonBackfill,
  type IncheonCheckpointRecord,
  type IncheonRunnerDeps,
} from './incheon-ic3-runner';
import { InMemoryDistributedLockStore } from './national-distributed-lock';
import { buildNationalSyncRegistry } from './national-region-registry';
import { MolitCentralQuotaBridge, getDefaultMolitQuotaBridge, setProcessMolitQuotaBridge } from './molit-central-quota-bridge';
import type { PrismaMolitQuotaStore } from './national-prisma-stores';
import type { CellReport } from './shared';
import { parseIncheonApplyArgs } from '../../../scripts/incheon-ic1-apply';

function report(lawdCd: string, dealYmd: string, over: Partial<CellReport> = {}): CellReport {
  return {
    lawdCd, dealYmd, status: 'COMPLETE', sourceTotalCount: 3, fetched: 3, blocked: 0, inserted: 3,
    updated: 0, unchanged: 0, reviewCandidates: 0, registryUpdated: 0, registryAmbiguousSkipped: 0, ...over,
  };
}

function harness(over: Partial<IncheonRunnerDeps> = {}) {
  const lockStore = new InMemoryDistributedLockStore();
  const tasks = new Map<string, IncheonCheckpointRecord>();
  const covered: string[] = [];
  const calls: string[] = [];
  const deps: IncheonRunnerDeps = {
    lockStore,
    checkpoints: {
      get: async (k) => tasks.get(k) ?? null,
      enqueue: async (i) => {
        const k = `${i.dataset}:${i.lawdCd}:${i.dealYmd}`;
        if (!tasks.has(k)) tasks.set(k, { status: 'PENDING', retryCount: 0, maxRetries: 3 });
      },
      completeWithFencing: async (p) => {
        tasks.get(p.taskKey)!.status = p.finalStatus;
        await lockStore.release(p);
        return { ok: true };
      },
      failWithBackoff: async (p) => {
        const t = tasks.get(p.taskKey)!;
        t.status = 'FAILED';
        t.retryCount++;
        await lockStore.release(p);
      },
    },
    syncCell: async (l, y) => {
      calls.push(`${l}:${y}`);
      return report(l, y);
    },
    recordCoverage: async (_m, _d, _r, cells) => {
      covered.push(...cells.map((c) => `${c.lawdCd}:${c.dealYmd}`));
      return { recorded: cells.length };
    },
    quotaRefusal: () => null,
    now: () => 1_000_000,
    log: () => {},
    ...over,
  };
  return { deps, tasks, covered, calls };
}

const input = { dataset: 'SALE' as const, currentYm: '202612', runId: 'ic3-test-run' };
const cells = [{ lawdCd: '28177', dealYmd: '202612' }, { lawdCd: '28177', dealYmd: '202611' }];

test('IC3 게이트: --apply와 두 승인 변수가 모두 있어야 통과하고 wave 승인은 섞이지 않는다', () => {
  const env = { ALLOW_PROD_DB_WRITE: '1', IC1_WAVE1_APPLY_APPROVED: '1' };
  assert.equal(checkIncheonApplyGate({ apply: true, wave: 'wave1', env }).ok, true);
  assert.equal(checkIncheonApplyGate({ apply: false, wave: 'wave1', env }).ok, false);
  assert.equal(checkIncheonApplyGate({ apply: true, wave: 'wave2', env }).ok, false);
  assert.equal(checkIncheonApplyGate({ apply: true, wave: 'wave1', env: {} }).ok, false);
});

test('IC3 레지스트리: G8 88개에 인천 11개를 비공개·비자동으로 병합한다', () => {
  const merged = buildNationalSyncRegistry(buildIncheonSyncRegistryEntries());
  assert.equal(merged.length, 99);
  const incheon = merged.filter((r) => r.sidoCode === '28');
  assert.equal(incheon.length, 11);
  assert.ok(incheon.every((r) => !r.publicEnabled && !r.autoSyncEnabled && !r.cronRegistered));
});

test('IC3 실행: 과거 월만 커버리지·COMPLETE, 현재 월은 PARTIAL이며 재실행 시 완료 셀은 호출하지 않는다', async () => {
  const h = harness();
  const first = await runIncheonBackfill({ ...input, cells }, h.deps);
  assert.equal(first.stopReason, null);
  assert.deepEqual(h.covered, ['28177:202611']);
  assert.equal(h.tasks.get('SALE:28177:202612')?.status, 'PARTIAL');
  assert.equal(h.tasks.get('SALE:28177:202611')?.status, 'COMPLETE');

  h.calls.length = 0;
  const second = await runIncheonBackfill({ ...input, cells }, h.deps);
  assert.deepEqual(h.calls, ['28177:202612']);
  assert.equal(second.skippedComplete, 1);
});

test('IC3 실행: 폐지 구코드·범위 밖 코드가 하나라도 있으면 아무 것도 호출하지 않는다', async () => {
  for (const bad of ['28260', '26350']) {
    const h = harness();
    await assert.rejects(runIncheonBackfill({ ...input, cells: [...cells, { lawdCd: bad, dealYmd: '202601' }] }, h.deps));
    assert.equal(h.calls.length, 0);
  }
});

test('IC3 실행: 쿼터 거절은 즉시 중단하고 셀을 PENDING으로 남긴다', async () => {
  const h = harness({
    syncCell: async (l, y) => report(l, y, { status: 'INVALID', fetched: 0, inserted: 0, deadlineReached: true }),
    quotaRefusal: () => 'QUOTA_RESERVE_PROTECTED',
  });
  const res = await runIncheonBackfill({ ...input, cells }, h.deps);
  assert.equal(res.stopReason, 'QUOTA_STOP:QUOTA_RESERVE_PROTECTED');
  assert.equal(res.processed.length, 1);
  assert.equal(h.tasks.get('SALE:28177:202612')?.status, 'PENDING');
  assert.equal(h.covered.length, 0);
});

test('IC3 실행: 연속 실패 한도에서 멈추고, 검토 대기 셀은 커버리지 없이 재호출을 보류한다', async () => {
  const failing = harness({ syncCell: async (l, y) => report(l, y, { status: 'INVALID', fetched: 0, inserted: 0 }) });
  const res = await runIncheonBackfill({ ...input, cells, maxConsecutiveErrors: 1 }, failing.deps);
  assert.equal(res.stopReason, 'MAX_CONSECUTIVE_ERRORS');
  assert.equal(failing.tasks.get('SALE:28177:202612')?.status, 'FAILED');

  const review = harness({ syncCell: async (l, y) => report(l, y, { reviewCandidates: 1 }) });
  const past = [{ lawdCd: '28177', dealYmd: '202611' }];
  await runIncheonBackfill({ ...input, cells: past }, review.deps);
  assert.equal(review.covered.length, 0);
  const again = await runIncheonBackfill({ ...input, cells: past }, review.deps);
  assert.equal(again.skippedReview, 1);
});

test('IC3 실행: 다른 실행이 잠근 셀은 건너뛴다', async () => {
  const h = harness();
  await h.deps.lockStore.acquire({ lockKey: 'sync:SALE:28177:202611', ownerId: 'other', ttlMs: 60_000, nowMs: 1_000_000 });
  const res = await runIncheonBackfill({ ...input, cells }, h.deps);
  assert.equal(res.skippedLocked, 1);
  assert.deepEqual(h.calls, ['28177:202612']);
});

test('IC3 쿼터 브리지: 백필 우선순위·리셋 확인을 강제하고 요청 상한에서 거절한다', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const store = {
    reserveAtomic: async (p: Record<string, unknown>) => {
      seen.push(p);
      return { ok: true, kstDate: '2026-12-12', operationKey: p.operationKey, remainingAfter: 5000 };
    },
  } as unknown as PrismaMolitQuotaStore;
  const bridge = new MolitCentralQuotaBridge(store, () => 'CENTRAL_RESERVE', {
    priorityOverride: 'BACKFILL',
    requireProviderResetForBackfill: true,
    maxRequests: 1,
  });
  const ok = await bridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE' });
  assert.equal(ok.proceed, true);
  assert.equal(seen[0].priority, 'BACKFILL');
  assert.equal(seen[0].requireProviderResetForBackfill, true);
  const capped = await bridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE' });
  assert.equal(capped.proceed, false);
  assert.equal(bridge.lastRefusal, 'RUN_CALL_CAP_REACHED');

  setProcessMolitQuotaBridge(bridge);
  assert.equal(await getDefaultMolitQuotaBridge(), bridge);
  setProcessMolitQuotaBridge(null);
  assert.notEqual(await getDefaultMolitQuotaBridge(), bridge);
});

test('IC3 CLI: 기본은 계획만이며 월·지역 필터, wave 범위, 호출 상한을 검증한다', () => {
  const now = new Date('2026-12-11T16:00:00Z'); // KST 2026-12-12
  const args = parseIncheonApplyArgs(['--wave=wave1', '--mode=sale', '--lawd=28177', '--from=202610'], now);
  assert.equal(args.apply, false);
  assert.equal(args.currentYm, '202612');
  assert.deepEqual(args.cells.map((c) => c.dealYmd), ['202612', '202611', '202610']);
  assert.equal(parseIncheonApplyArgs(['--wave=wave2', '--mode=rent'], now).cells.length, 4 * 24);
  assert.throws(() => parseIncheonApplyArgs(['--wave=wave1', '--mode=sale', '--lawd=28275'], now), /EMPTY_SELECTION/);
  assert.throws(() => parseIncheonApplyArgs(['--wave=wave1', '--mode=sale', '--max-calls=9000'], now), /INVALID_MAX_CALLS/);
});

import { isUnmeteredPreview, unrecognizedBridgeMode } from './molit-central-quota-bridge';
import type { OperationLedgerSnapshot } from './molit-quota-drift';

const NOW_MS = 1_000_000;
function ledger(over: Partial<OperationLedgerSnapshot> = {}): OperationLedgerSnapshot {
  return {
    kstDate: '2026-12-12', operationKey: 'APT_SALE', dailyLimit: 10_000, cronReserve: 2_000, reservedCalls: 0,
    consumedCalls: 993, uncertainCalls: 0, providerRemaining: 2_538, providerReportedAtMs: NOW_MS - 60_000,
    providerResetConfirmed: true, ...over,
  };
}

test('G8.6 사전 점검: 여유가 있으면 통과하고, 막히면 셀을 하나도 호출하지 않는다', async () => {
  const ok = harness({ quota: { snapshot: async () => ledger(), plannedCalls: 5 } });
  const passed = await runIncheonBackfill({ ...input, cells: [cells[1]] }, ok.deps);
  assert.equal(passed.quotaHealth?.ok, true);
  assert.equal(ok.calls.length, 1);

  const low = harness({ quota: { snapshot: async () => ledger({ providerRemaining: 2_100 }), plannedCalls: 5 } });
  const blocked = await runIncheonBackfill({ ...input, cells }, low.deps);
  assert.equal(blocked.stopReason, 'PREFLIGHT_BLOCKED:LOW_HEADROOM');
  assert.equal(low.calls.length, 0);
  assert.equal(low.tasks.size, 0);
});

test('G8.6 사전 점검: 제공자 값이 오래됐으면 표본 1건으로 새로 받은 뒤 다시 판정한다(한 번만)', async () => {
  let fresh = false;
  let refreshes = 0;
  const h = harness({
    quota: {
      snapshot: async () => ledger({ providerReportedAtMs: fresh ? NOW_MS - 1_000 : NOW_MS - 3_600_000 }),
      refresh: async () => { refreshes++; fresh = true; },
      plannedCalls: 5,
    },
  });
  const res = await runIncheonBackfill({ ...input, cells: [cells[1]] }, h.deps);
  assert.equal(refreshes, 1);
  assert.equal(res.stopReason, null);

  const stuck = harness({ quota: { snapshot: async () => ledger({ providerReportedAtMs: NOW_MS - 3_600_000 }), refresh: async () => { refreshes++; }, plannedCalls: 5 } });
  const blocked = await runIncheonBackfill({ ...input, cells }, stuck.deps);
  assert.equal(refreshes, 2);
  assert.equal(blocked.stopReason, 'PREFLIGHT_BLOCKED:PROVIDER_STALE');
  assert.equal(stuck.calls.length, 0);
});

test('G8.6 브리지: 계측 안 되는 Preview만 막고 Production·로컬·명시 허용은 그대로다', async () => {
  assert.equal(isUnmeteredPreview({ VERCEL_ENV: 'preview' }), true);
  assert.equal(isUnmeteredPreview({ VERCEL_ENV: 'preview', MOLIT_PREVIEW_LIVE_ALLOWED: '1' }), false);
  assert.equal(isUnmeteredPreview({ VERCEL_ENV: 'production' }), false);
  assert.equal(isUnmeteredPreview({}), false);

  const preview = new MolitCentralQuotaBridge(null, () => 'LEGACY', { env: { VERCEL_ENV: 'preview' } });
  const refused = await preview.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE' });
  assert.equal(refused.proceed, false);
  assert.equal(preview.lastRefusal, 'UNMETERED_PREVIEW_BLOCKED');
  assert.equal(preview.requestCount, 0);

  const prod = new MolitCentralQuotaBridge(null, () => 'LEGACY', { env: { VERCEL_ENV: 'production' } });
  assert.equal((await prod.beforeHttpRequest({ priority: 'CRON' })).proceed, true);
  const local = new MolitCentralQuotaBridge(null, () => 'LEGACY', { env: {} });
  assert.equal((await local.beforeHttpRequest({ priority: 'CRON' })).proceed, true);
});

test('G8.6 브리지: 알 수 없는 모드 값은 조용히 넘어가지 않고 드러난다', () => {
  assert.equal(unrecognizedBridgeMode({ MOLIT_QUOTA_BRIDGE_MODE: 'OBSERV' }), 'OBSERV');
  assert.equal(unrecognizedBridgeMode({ MOLIT_QUOTA_BRIDGE_MODE: 'observe' }), null);
  assert.equal(unrecognizedBridgeMode({}), null);
});

import * as fs from 'node:fs';
import * as path from 'node:path';

test('G8.6+ 쓰기 직전 락: 정상이면 임대를 TTL만큼 다시 늘리고, 만료됐으면 쓰기 전에 멈춘다(재시도 횟수 불변)', async () => {
  let t = 1_000_000;
  let expiryAfterRenew = 0;
  const ok = harness({
    now: () => t,
    syncCell: async (l, y, ctx) => {
      t += 4 * 60_000; // 수집이 오래 걸려도 TTL(5분) 안
      await ctx.beforeWrite();
      expiryAfterRenew = (await ok.deps.lockStore.getLock(`sync:SALE:${l}:${y}`))!.expiresAtMs;
      return report(l, y);
    },
  });
  const done = await runIncheonBackfill({ ...input, cells: [cells[1]] }, ok.deps);
  assert.equal(done.stopReason, null);
  assert.equal(expiryAfterRenew, t + 5 * 60_000); // 쓰기 시작 시점부터 전체 임대가 남는다

  let wrote = false;
  const lost = harness({
    now: () => t,
    syncCell: async (l, y, ctx) => {
      t += 10 * 60_000; // TTL 초과 — 락 만료
      await ctx.beforeWrite(); // 던진다
      wrote = true;
      return report(l, y);
    },
  });
  const res = await runIncheonBackfill({ ...input, cells }, lost.deps);
  assert.match(res.stopReason ?? '', /^LOCK_LOST_BEFORE_WRITE:LOCK_EXPIRED/);
  assert.equal(wrote, false);
  assert.equal(lost.covered.length, 0);
  assert.equal(lost.tasks.get('SALE:28177:202612')?.status, 'PENDING');
  assert.equal(lost.tasks.get('SALE:28177:202612')?.retryCount, 0);
  assert.equal(lost.calls.length, 0);
});

test('G8.6+ 쓰기 직전 락: 다른 실행자가 락을 가져갔으면(OWNER_MISMATCH) 쓰지 않고 멈춘다', async () => {
  let t = 1_000_000;
  const stolen = harness({
    now: () => t,
    syncCell: async (l, y, ctx) => {
      t += 6 * 60_000;
      // 만료 후 다른 실행자가 같은 셀 락을 선점
      await stolen.deps.lockStore.acquire({ lockKey: `sync:SALE:${l}:${y}`, ownerId: 'other-runner', ttlMs: 300_000, nowMs: t });
      await ctx.beforeWrite();
      return report(l, y);
    },
  });
  const res = await runIncheonBackfill({ ...input, cells: [cells[1]] }, stolen.deps);
  assert.match(res.stopReason ?? '', /^LOCK_LOST_BEFORE_WRITE:(OWNER_MISMATCH|FENCING_MISMATCH)/);
  assert.equal(stolen.covered.length, 0);
});

test('G8.6+ 계약: 매매·전월세 코어는 첫 DB 쓰기 앞에서 beforeWrite를 부르고, 옵션이 없으면 아무 일도 하지 않는다', () => {
  for (const [file, firstWrite] of [
    ['sale-sync-core.ts', 'apartmentTradeHistory.createMany'],
    ['rent-sync-core.ts', 'apartmentRentHistory.createMany'],
  ] as const) {
    const src = fs.readFileSync(path.resolve(__dirname, file), 'utf8');
    const hook = src.indexOf('cellOpts.beforeWrite) await cellOpts.beforeWrite()');
    const write = src.indexOf(firstWrite);
    assert.ok(hook > 0 && write > hook, `${file}: beforeWrite가 첫 쓰기 앞에 없다`);
    assert.equal(src.split('cellOpts.beforeWrite) await').length - 1, 1, `${file}: 호출은 정확히 한 곳`);
  }
});

import { isPublicRegionAllowed } from '../region/enablement';
import { INCHEON_ALL_11_DISTRICTS, INCHEON_LEGACY_PRE_202607_CODES } from '../region/incheon-ic1-readiness';

test('INCHEON_IC4 배포 안전: 인천 현행·구코드는 모든 공개·수집 축에서 닫혀 있다(배포해도 공개·자동수집 0)', () => {
  const axes = ['app', 'search', 'map', 'detail', 'report', 'stats', 'supply', 'sitemap', 'seoIndex', 'cronSync'] as const;
  for (const code of [...INCHEON_ALL_11_DISTRICTS, ...INCHEON_LEGACY_PRE_202607_CODES]) {
    for (const axis of axes) assert.equal(isPublicRegionAllowed(code, axis), false, `${code}.${axis}`);
  }
  // 기존 지역은 그대로 열려 있다(회귀 보호)
  assert.equal(isPublicRegionAllowed('26350', 'app'), true);
});
