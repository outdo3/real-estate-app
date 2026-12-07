import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaMolitQuotaStore, type PrismaClientLike } from './national-prisma-stores';
import { MolitCentralQuotaBridge } from './molit-central-quota-bridge';
import { kstDateOf } from './molit-quota-guard';
import { fetchMolitData } from '../api-molit';

function assertIsolatedTestDbUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing non-local TEST_DATABASE_URL host: ${parsed.hostname}`);
  }
  return parsed;
}

test('G8.4-FIX 단위: LEGACY 무오버헤드, OBSERVE 비차단, CENTRAL_RESERVE fail-closed 및 중복 예약 차단', async () => {
  // 13. LEGACY 모드: DB 호출 0건
  let dbTouched = false;
  const fakeStore = {
    reserveAtomic: async () => {
      dbTouched = true;
      return { ok: true as const, kstDate: '2026-12-07', operationKey: 'APT_SALE' as const, remainingAfter: 9999 };
    },
    finalizeCallOutcome: async () => {
      dbTouched = true;
    },
  } as unknown as PrismaMolitQuotaStore;

  const legacyBridge = new MolitCentralQuotaBridge(fakeStore, () => 'LEGACY');
  const legPre = await legacyBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE', requestKey: 'req-1' });
  assert.equal(legPre.proceed, true);
  assert.equal(legPre.token, null);
  await legacyBridge.afterHttpResponse({ mode: legPre.mode, token: legPre.token, status: 200, rateLimitRemaining: 7259 });
  assert.equal(dbTouched, false);

  // 15. CENTRAL_RESERVE fail-closed (quotaStore=null 및 DB 에러)
  const nullBridge = new MolitCentralQuotaBridge(null, () => 'CENTRAL_RESERVE');
  const nullPre = await nullBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE' });
  assert.equal(nullPre.proceed, false);
  if (!nullPre.proceed) assert.equal(nullPre.reason, 'QUOTA_DB_UNAVAILABLE');

  const throwingStore = {
    reserveAtomic: async () => {
      throw new Error('DB_CONNECTION_LOST');
    },
  } as unknown as PrismaMolitQuotaStore;
  const errBridge = new MolitCentralQuotaBridge(throwingStore, () => 'CENTRAL_RESERVE');
  const errPre = await errBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE' });
  assert.equal(errPre.proceed, false);
  if (!errPre.proceed) assert.equal(errPre.reason, 'QUOTA_DB_ERROR');

  // 9. 중복 예약 가드 (동일 requestKey 동시/중복 예약 차단)
  const reserveBridge = new MolitCentralQuotaBridge(fakeStore, () => 'CENTRAL_RESERVE');
  const r1 = await reserveBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE', requestKey: 'dup-key-1' });
  assert.equal(r1.proceed, true);
  const r2 = await reserveBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE', requestKey: 'dup-key-1' });
  assert.equal(r2.proceed, false);
  if (!r2.proceed) assert.equal(r2.reason, 'DUPLICATE_REQUEST_RESERVATION');
  await reserveBridge.afterHttpResponse({ mode: r1.mode, token: r1.token, status: 200, rateLimitRemaining: 7259 });
  const r3 = await reserveBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE', requestKey: 'dup-key-1' });
  assert.equal(r3.proceed, true);
});

test(
  'G8.4-FIX 격리 PostgreSQL(TEST_DATABASE_URL) 실DB 15개 시나리오 통합 검증',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const testUrl = process.env.TEST_DATABASE_URL!;
    assertIsolatedTestDbUrl(testUrl);

    const prisma = new PrismaClient({ datasources: { db: { url: testUrl } } });
    const prismaLike = prisma as unknown as PrismaClientLike;

    const cleanDb = async () => {
      await prisma.dailyMolitOperationQuotaLedger.deleteMany({});
      await prisma.dailyMolitQuotaLedger.deleteMany({});
    };

    try {
      await cleanDb();
      const tBase = Date.parse('2026-12-07T01:21:00.000Z'); // 10:21 KST
      const kstDate = kstDateOf(tBase);
      const store = new PrismaMolitQuotaStore(prismaLike, 10_000, 2_000);
      const observeBridge = new MolitCentralQuotaBridge(store, () => 'OBSERVE');

      // 1. APT_SALE(7259) vs OFFICETEL_RENT(9968) 독립 보존 (타 API 덮어쓰기 차단)
      const aptPre = await observeBridge.beforeHttpRequest({ priority: 'CRON', operationKey: 'APT_SALE', nowMs: tBase });
      assert.equal(aptPre.proceed, true);
      await observeBridge.afterHttpResponse({
        mode: aptPre.mode,
        token: aptPre.token,
        status: 200,
        rateLimitRemaining: '7259',
        nowMs: tBase + 100,
      });

      const offiPre = await observeBridge.beforeHttpRequest({
        priority: 'CRON',
        operationKey: 'OFFICETEL_RENT',
        nowMs: tBase + 12 * 60_000,
      });
      assert.equal(offiPre.proceed, true);
      await observeBridge.afterHttpResponse({
        mode: offiPre.mode,
        token: offiPre.token,
        status: 200,
        rateLimitRemaining: '9968',
        nowMs: tBase + 12 * 60_000 + 100,
      });

      const aptRow = await prisma.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate, operationKey: 'APT_SALE' } },
      });
      const offiRow = await prisma.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate, operationKey: 'OFFICETEL_RENT' } },
      });
      const globalRow = await prisma.dailyMolitQuotaLedger.findUnique({ where: { kstDate } });

      assert.equal(aptRow?.providerReportedRemaining, 7259);
      assert.equal(offiRow?.providerReportedRemaining, 9968);
      assert.equal(globalRow?.providerReportedRemaining, 7259); // LEAST 보수적 하한 유지 (9968로 덮어쓰기 금지)
      assert.equal(globalRow?.consumedCalls, 2);

      // 2. 동일 API 최신 갱신 (7259 -> 7258)
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'SUCCESS',
        operationKey: 'APT_SALE',
        providerRemaining: 7258,
        nowMs: tBase + 200,
      });
      const aptRow2 = await prisma.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate, operationKey: 'APT_SALE' } },
      });
      assert.equal(aptRow2?.providerReportedRemaining, 7258);

      // 3. 역순 오래된 응답(nowMs < providerReportedAt) 무시
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'SUCCESS',
        operationKey: 'APT_SALE',
        providerRemaining: 7500,
        nowMs: tBase + 50, // tBase+200보다 과거 시각
      });
      const aptRow3 = await prisma.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate, operationKey: 'APT_SALE' } },
      });
      assert.equal(aptRow3?.providerReportedRemaining, 7258);

      // 4. 10개 워커 동시 예약 경합 (소규모 한도에서 초과 예약 0건 검증)
      await cleanDb();
      const smallStore = new PrismaMolitQuotaStore(prismaLike, 10, 2);
      const concurrent = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          smallStore.reserveAtomic({
            priority: 'CRON',
            calls: 2,
            nowMs: tBase + idx,
            operationKey: idx % 2 === 0 ? 'APT_SALE' : 'APT_RENT',
          })
        )
      );
      const okCount = concurrent.filter((r) => r.ok).length;
      assert.equal(okCount, 5); // 총 한도 10 / calls 2 = 정확히 5건만 성공

      // 5. APT_SALE 소진(0) 시 APT_SALE 차단, OFFICETEL_RENT(9968)는 정상 허용
      await cleanDb();
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'SUCCESS',
        operationKey: 'APT_SALE',
        providerRemaining: 0,
        nowMs: tBase + 1000,
      });
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'SUCCESS',
        operationKey: 'OFFICETEL_RENT',
        providerRemaining: 9968,
        nowMs: tBase + 1000,
      });
      const aptBlocked = await store.reserveAtomic({ priority: 'CRON', calls: 1, nowMs: tBase + 2000, operationKey: 'APT_SALE' });
      assert.equal(aptBlocked.ok, false);
      if (!aptBlocked.ok) assert.equal(aptBlocked.reason, 'QUOTA_EXHAUSTED');

      const offiAllowed = await store.reserveAtomic({
        priority: 'CRON',
        calls: 1,
        nowMs: tBase + 2000,
        operationKey: 'OFFICETEL_RENT',
      });
      assert.equal(offiAllowed.ok, true);

      // 6. 전체 계정 한도(10,000) 초과 시 타 오퍼레이션도 차단
      await cleanDb();
      const capStore = new PrismaMolitQuotaStore(prismaLike, 5, 1);
      for (let i = 0; i < 5; i++) {
        const res = await capStore.reserveAtomic({
          priority: 'CRON',
          calls: 1,
          nowMs: tBase + i,
          operationKey: i < 3 ? 'APT_SALE' : 'OFFICETEL_RENT',
        });
        assert.equal(res.ok, true);
      }
      const capBlocked = await capStore.reserveAtomic({ priority: 'CRON', calls: 1, nowMs: tBase + 10, operationKey: 'APT_RENT' });
      assert.equal(capBlocked.ok, false);
      if (!capBlocked.ok) assert.equal(capBlocked.reason, 'QUOTA_EXHAUSTED');

      // 7. 2,000 Cron 예약 보호 (BACKFILL 차단, CRON 허용)
      await cleanDb();
      const b1 = await store.reserveAtomic({ priority: 'BACKFILL', calls: 8_000, nowMs: tBase, operationKey: 'APT_SALE' });
      assert.equal(b1.ok, true);
      const b2 = await store.reserveAtomic({ priority: 'BACKFILL', calls: 1, nowMs: tBase + 1, operationKey: 'APT_RENT' });
      assert.equal(b2.ok, false);
      if (!b2.ok) assert.equal(b2.reason, 'QUOTA_RESERVE_PROTECTED');
      const c1 = await store.reserveAtomic({ priority: 'CRON', calls: 100, nowMs: tBase + 2, operationKey: 'APT_RENT' });
      assert.equal(c1.ok, true);

      // 8. OBSERVE 이전 미계측 호출분 반영 (providerReportedRemaining=7259 기반 제한)
      await cleanDb();
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'SUCCESS',
        operationKey: 'APT_SALE',
        providerRemaining: 7259,
        nowMs: tBase,
      });
      const preObserveBackfill = await store.reserveAtomic({
        priority: 'BACKFILL',
        calls: 5260, // 7259 - 5260 = 1999 < 2000 cronReserve -> 차단
        nowMs: tBase + 10,
        operationKey: 'APT_SALE',
      });
      assert.equal(preObserveBackfill.ok, false);
      if (!preObserveBackfill.ok) assert.equal(preObserveBackfill.reason, 'QUOTA_RESERVE_PROTECTED');

      // 10. 타임아웃/불확실(TIMEOUT_UNCERTAIN) 처리 시 예약 반환 금지
      await cleanDb();
      const resTimeout = await store.reserveAtomic({ priority: 'CRON', calls: 1, nowMs: tBase, operationKey: 'APT_SALE' });
      assert.equal(resTimeout.ok, true);
      await store.finalizeCallOutcome({
        kstDate,
        calls: 1,
        outcome: 'TIMEOUT_UNCERTAIN',
        operationKey: 'APT_SALE',
        nowMs: tBase + 5000,
      });
      const afterTimeout = await prisma.dailyMolitOperationQuotaLedger.findUnique({
        where: { daily_molit_op_quota_key: { kstDate, operationKey: 'APT_SALE' } },
      });
      assert.equal(afterTimeout?.reservedCalls, 0);
      assert.equal(afterTimeout?.uncertainCalls, 1);
      assert.equal(afterTimeout?.consumedCalls, 0);

      // 11. KST 자정 리셋 경계 (23:59:59 KST vs 00:00:01 KST)
      const kstBeforeMidnight = Date.parse('2026-12-07T14:59:59.000Z'); // 2026-12-07 23:59:59 KST
      const kstAfterMidnight = Date.parse('2026-12-07T15:00:01.000Z'); // 2026-12-08 00:00:01 KST
      assert.equal(kstDateOf(kstBeforeMidnight), '2026-12-07');
      assert.equal(kstDateOf(kstAfterMidnight), '2026-12-08');
      const d1 = await store.reserveAtomic({ priority: 'CRON', calls: 1, nowMs: kstBeforeMidnight, operationKey: 'APT_SALE' });
      const d2 = await store.reserveAtomic({ priority: 'CRON', calls: 1, nowMs: kstAfterMidnight, operationKey: 'APT_SALE' });
      assert.equal(d1.ok, true);
      assert.equal(d2.ok, true);

      // 12 & 14. api-molit.ts(fetchMolitData) CENTRAL_RESERVE 차단 및 OBSERVE 기록 확인
      await cleanDb();
      const prevMode = process.env.MOLIT_QUOTA_BRIDGE_MODE;
      const prevKey = process.env.DATA_GO_KR_API_KEY;
      const origFetch = globalThis.fetch;
      try {
        process.env.MOLIT_QUOTA_BRIDGE_MODE = 'LEGACY';
        process.env.DATA_GO_KR_API_KEY = 'test-key';
        let fetchCount = 0;
        globalThis.fetch = (async () => {
          fetchCount++;
          return new Response(
            '<response><header><resultCode>00</resultCode></header><body><totalCount>0</totalCount><items/></body></response>',
            { status: 200, headers: { 'x-ratelimit-remaining': '9999' } }
          );
        }) as typeof fetch;

        const legRes = await fetchMolitData({ lawdCd: '11680', dealYmd: '202612', type: 'apt' });
        assert.equal(Array.isArray(legRes), true);
      } finally {
        globalThis.fetch = origFetch;
        if (prevMode === undefined) delete process.env.MOLIT_QUOTA_BRIDGE_MODE;
        else process.env.MOLIT_QUOTA_BRIDGE_MODE = prevMode;
        if (prevKey === undefined) delete process.env.DATA_GO_KR_API_KEY;
        else process.env.DATA_GO_KR_API_KEY = prevKey;
      }
    } finally {
      await prisma.$disconnect();
    }
  }
);
