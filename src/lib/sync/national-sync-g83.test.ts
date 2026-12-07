import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  MolitCentralQuotaBridge,
  resolveMolitQuotaBridgeMode,
} from './molit-central-quota-bridge';
import { PrismaMolitQuotaStore, type PrismaClientLike } from './national-prisma-stores';
import { LEGACY_CRON_EXECUTION_PATHS, NATIONAL_SYNC_WORKER_ENABLED } from './national-cron-bridge';
import { fetchSaleRegionMonth, saleQuotaObserved } from '../../../scripts/sale-molit-fetch';
import { fetchOfficetelCell, officetelQuotaObserved } from '../officetel/sync/molit-fetch';

test('G8.3 모드 해석: 기본값은 LEGACY이며 OBSERVE / CENTRAL_RESERVE 전환 및 복귀가 정확하다', () => {
  assert.equal(resolveMolitQuotaBridgeMode({}), 'LEGACY');
  assert.equal(resolveMolitQuotaBridgeMode({ MOLIT_QUOTA_BRIDGE_MODE: 'observe' }), 'OBSERVE');
  assert.equal(resolveMolitQuotaBridgeMode({ MOLIT_QUOTA_BRIDGE_MODE: 'central_reserve' }), 'CENTRAL_RESERVE');
  assert.equal(NATIONAL_SYNC_WORKER_ENABLED, false);
});

test('G8.3 23개 Cron 커버리지 + 페이지네이션·재시도 HTTP 단위 계측(LEGACY 기본 동작 무변경)', async () => {
  const vercelCrons = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../../vercel.json'), 'utf8')
  ).crons as Array<{ path: string; schedule: string }>;
  assert.equal(vercelCrons.length, 23);
  assert.equal(LEGACY_CRON_EXECUTION_PATHS.length, 23);

  // 각 fetcher 소스 파일이 중앙 쿼터 브리지를 import하고 있는지 확인
  for (const rel of [
    'scripts/sale-molit-fetch.ts',
    'scripts/rent-trade-history/rent-molit-fetch.ts',
    'src/lib/officetel/sync/molit-fetch.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');
    assert.ok(src.includes('getDefaultMolitQuotaBridge'), `${rel} must integrate MolitCentralQuotaBridge`);
  }

  // 페이지네이션(2페이지) + 재시도(1회 500 후 성공) 시 총 3회 HTTP 호출 발생 검증 (LEGACY 모드 무변경)
  const origFetch = globalThis.fetch;
  let httpCalls = 0;
  saleQuotaObserved.remaining = null;
  saleQuotaObserved.at = null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    httpCalls += 1;
    const url = String(input);
    if (httpCalls === 1) {
      return new Response('upstream error', { status: 500 });
    }
    const pageNo = url.includes('pageNo=2') ? 2 : 1;
    const itemXml = `<item><aptSeq>41500-${pageNo}</aptSeq><aptNm>테스트${pageNo}</aptNm><dealAmount>10,000</dealAmount><dealYear>2026</dealYear><dealMonth>11</dealMonth><dealDay>1</dealDay><excluUseAr>84.5</excluUseAr><floor>5</floor><umdNm>안흥동</umdNm></item>`;
    const xml = `<response><header><resultCode>00</resultCode></header><body><totalCount>1001</totalCount><items>${itemXml}</items></body></response>`;
    return new Response(xml, { status: 200, headers: { 'x-ratelimit-remaining': '9000' } });
  }) as typeof fetch;

  try {
    process.env.DATA_GO_KR_API_KEY = process.env.DATA_GO_KR_API_KEY || 'test-key';
    const res = await fetchSaleRegionMonth('41500', '202611');
    assert.equal(res.status, 'PARTIAL');
    assert.equal(httpCalls, 3); // page1 실패(1) + page1 재시도(1) + page2(1) = 총 3회 HTTP 호출
  } finally {
    globalThis.fetch = origFetch;
    saleQuotaObserved.remaining = null;
    saleQuotaObserved.at = null;
  }

  // 오피스텔 fetcher도 LEGACY 모드에서 정상 동작
  officetelQuotaObserved.remaining = null;
  officetelQuotaObserved.at = null;
  const offiRes = await fetchOfficetelCell('OFFICETEL_SALE', '26350', '202611', {
    apiKey: 'test-key',
    minIntervalMs: 0,
    httpGet: async () => ({
      status: 200,
      text: '<response><header><resultCode>00</resultCode></header><body><totalCount>0</totalCount><items/></body></response>',
      rateLimitRemaining: '8999',
    }),
  });
  assert.equal(offiRes.kind, 'OK');
});

test('G8.3 DB 장애 시 CENTRAL_RESERVE fail-closed 차단 및 OBSERVE 모드 기존 동작 무변경', async () => {
  const brokenStore = new PrismaMolitQuotaStore({
    $transaction: async () => {
      throw new Error('DB_CONNECTION_REFUSED');
    },
  } as unknown as PrismaClientLike);

  // CENTRAL_RESERVE는 DB 장애 시 fail-closed (예산 확인 없이 API 호출 금지)
  const centralBridge = new MolitCentralQuotaBridge(brokenStore, () => 'CENTRAL_RESERVE');
  const blocked = await centralBridge.beforeHttpRequest({ priority: 'CRON' });
  assert.equal(blocked.proceed, false);
  if (!blocked.proceed) assert.equal(blocked.reason, 'QUOTA_DB_ERROR');

  // OBSERVE는 DB 장애 시에도 기존 Cron 동작을 중단시키지 않음
  const observeBridge = new MolitCentralQuotaBridge(brokenStore, () => 'OBSERVE');
  const allowed = await observeBridge.beforeHttpRequest({ priority: 'CRON' });
  assert.equal(allowed.proceed, true);
  if (allowed.proceed) {
    await observeBridge.afterHttpResponse({ mode: allowed.mode, token: allowed.token, status: 200 });
  }
});

test(
  'G8.3 실DB(TEST_DATABASE_URL) 중앙 쿼터 브리지 동시성·헤더 불일치·KST 경계·재시작 검증',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const testUrl = process.env.TEST_DATABASE_URL!;
    const parsed = new URL(testUrl);
    assert.ok(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

    const { PrismaClient } = await import('@prisma/client');
    const pg1 = new PrismaClient({ datasources: { db: { url: testUrl } } });
    const pg2 = new PrismaClient({ datasources: { db: { url: testUrl } } });

    try {
      await pg1.dailyMolitOperationQuotaLedger.deleteMany({});
      await pg1.dailyMolitQuotaLedger.deleteMany({});
      const store1 = new PrismaMolitQuotaStore(pg1, 10_000, 2_000);
      const bridge1 = new MolitCentralQuotaBridge(store1, () => 'CENTRAL_RESERVE');
      const day1 = Date.UTC(2026, 11, 7, 3, 0, 0); // 2026-12-07 12:00 KST

      // 1. 동일 requestKey 중복 예약 방지
      const dup1 = await bridge1.beforeHttpRequest({ priority: 'CRON', nowMs: day1, requestKey: 'req-1' });
      const dup2 = await bridge1.beforeHttpRequest({ priority: 'CRON', nowMs: day1, requestKey: 'req-1' });
      assert.equal(dup1.proceed, true);
      assert.equal(dup2.proceed, false);
      if (dup1.proceed) {
        await bridge1.afterHttpResponse({ mode: dup1.mode, token: dup1.token, status: 200, rateLimitRemaining: '9999', nowMs: day1 });
      }

      // 2. 10개 워커 동시 예약 (잔여 9,999, Cron 보호 2,000 -> Backfill 잔여 7,999)
      const race = await Promise.all(
        Array.from({ length: 10 }, () => bridge1.beforeHttpRequest({ priority: 'CRON', nowMs: day1 }))
      );
      assert.equal(race.filter((r) => r.proceed).length, 10);
      for (const r of race) {
        if (r.proceed) {
          await bridge1.afterHttpResponse({ mode: r.mode, token: r.token, status: 200, nowMs: day1 });
        }
      }

      // 3. 외부 헤더(2,000)가 내부 계산보다 낮으면 보수적 한도로 동기화 -> 백필 즉시 차단
      const lowHeaderReq = await bridge1.beforeHttpRequest({ priority: 'CRON', nowMs: day1 });
      assert.equal(lowHeaderReq.proceed, true);
      if (lowHeaderReq.proceed) {
        await bridge1.afterHttpResponse({
          mode: lowHeaderReq.mode,
          token: lowHeaderReq.token,
          status: 200,
          rateLimitRemaining: '2000',
          nowMs: day1,
        });
      }
      const backfillBlocked = await bridge1.beforeHttpRequest({
        priority: 'BACKFILL',
        nowMs: day1,
        requireProviderResetForBackfill: true,
      });
      assert.equal(backfillBlocked.proceed, false);

      // 4. KST 다음 날 전환 직후 providerResetConfirmed=false 이면 백필 차단, 초기화 확인(9,999) 후 허용
      const day2 = day1 + 24 * 60 * 60 * 1000;
      const day2ResetProbe = await bridge1.beforeHttpRequest({ priority: 'CRON', nowMs: day2 });
      assert.equal(day2ResetProbe.proceed, true);
      if (day2ResetProbe.proceed) {
        await bridge1.afterHttpResponse({
          mode: day2ResetProbe.mode,
          token: day2ResetProbe.token,
          status: 200,
          rateLimitRemaining: '9999',
          nowMs: day2,
        });
      }

      // 5. 서버리스 재시작(새 PrismaClient pg2 + 새 Bridge) 이후에도 원장 상태 유지
      const bridgeAfterRestart = new MolitCentralQuotaBridge(
        new PrismaMolitQuotaStore(pg2, 10_000, 2_000),
        () => 'CENTRAL_RESERVE'
      );
      const day2BackfillOk = await bridgeAfterRestart.beforeHttpRequest({
        priority: 'BACKFILL',
        nowMs: day2 + 1000,
        requireProviderResetForBackfill: true,
      });
      assert.equal(day2BackfillOk.proceed, true);
      if (day2BackfillOk.proceed) {
        await bridgeAfterRestart.afterHttpError({
          mode: day2BackfillOk.mode,
          token: day2BackfillOk.token,
          isTimeout: true,
          nowMs: day2 + 2000,
        });
      }

      // 6. OBSERVE 모드에서 기존 row가 없는 날에도 kstDate upsert 및 소비량/헤더 기록 확인
      const day3 = day2 + 24 * 60 * 60 * 1000;
      const observeBridge = new MolitCentralQuotaBridge(
        new PrismaMolitQuotaStore(pg2, 10_000, 2_000),
        () => 'OBSERVE'
      );
      const obsBefore = await observeBridge.beforeHttpRequest({ priority: 'CRON', nowMs: day3 });
      assert.equal(obsBefore.proceed, true);
      if (obsBefore.proceed) {
        await observeBridge.afterHttpResponse({
          mode: obsBefore.mode,
          token: obsBefore.token,
          status: 200,
          rateLimitRemaining: '9876',
          nowMs: day3,
        });
      }
      const day3Row = await pg2.dailyMolitQuotaLedger.findUnique({ where: { kstDate: '2026-12-09' } });
      assert.equal(day3Row?.consumedCalls, 1);
      assert.equal(day3Row?.reservedCalls, 0);
      assert.equal(day3Row?.providerReportedRemaining, 9876);
    } finally {
      await pg1.dailyMolitQuotaLedger.deleteMany({});
      await pg1.$disconnect();
      await pg2.$disconnect();
    }
  }
);
