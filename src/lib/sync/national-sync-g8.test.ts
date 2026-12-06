import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildNationalSyncRegistry,
  getAutoSyncTargets,
  getWave3And4SchedulerCandidates,
  type NationalSyncRegionEntry,
} from './national-region-registry';
import {
  buildSyncCellLockKey,
  commitWithFencing,
  InMemoryDistributedLockStore,
} from './national-distributed-lock';
import { CentralMolitQuotaManager } from './national-quota-manager';
import {
  InMemorySyncTaskQueue,
  NATIONAL_SCHEDULER_ARCHITECTURE,
} from './national-sync-queue';

test('G8 레지스트리: 기존 88개(부산16+서울25+경기47) 통합, Wave3/4 16개 후보, 공개/수집 분리, 인천 확장 어댑터', () => {
  const registry = buildNationalSyncRegistry();
  assert.equal(registry.length, 88);
  assert.equal(getAutoSyncTargets(registry).length, 88);

  const wave34 = getWave3And4SchedulerCandidates(registry);
  assert.equal(wave34.length, 16);
  for (const item of wave34) {
    assert.equal(typeof item.publicEnabled, 'boolean');
    assert.equal(item.autoSyncEnabled, true);
    assert.equal(item.cronRegistered, false);
  }

  // 화성시 행정구역 개편 이력 유지
  const dongtan = registry.find((r) => r.lawdCd === '41597');
  assert.ok(dongtan?.reorgHistory?.legacyCodes.includes('41590'));

  // 인천 신규 지역을 공개=false / 자동수집=true 로 등록해도 기존 88개에 영향 없음
  const incheonSample: NationalSyncRegionEntry = {
    sidoCode: '28',
    sidoName: '인천광역시',
    lawdCd: '28155',
    name: '영종구',
    fullName: '인천광역시 영종구',
    reorgHistory: { effectiveYm: '202607', legacyCodes: ['28110'], note: '중구 영종권역 분구' },
    collectSale: true,
    collectRent: true,
    publicEnabled: false,
    autoSyncEnabled: true,
    cronRegistered: false,
    lastSuccessAt: null,
    lastCollectedYm: null,
    errorState: { status: 'OK', retryCount: 0, lastError: null, nextRetryAt: null },
  };
  const withIncheon = buildNationalSyncRegistry([incheonSample]);
  assert.equal(withIncheon.length, 89);
  assert.equal(withIncheon.find((r) => r.lawdCd === '28155')?.publicEnabled, false);
  assert.equal(withIncheon.find((r) => r.lawdCd === '28155')?.autoSyncEnabled, true);
  assert.equal(NATIONAL_SCHEDULER_ARCHITECTURE.selected, 'CENTRAL_QUEUE_WITH_SHARDED_WORKERS');
});

test('G8 분산 락: 동일 지역 중복 실행 방지, 만료 복구, fencing token 늦은 쓰기 차단', async () => {
  const store = new InMemoryDistributedLockStore();
  const key = buildSyncCellLockKey('SALE', '41500', '202611');

  const a1 = await store.acquire({ lockKey: key, ownerId: 'worker-A', ttlMs: 1000, nowMs: 1000 });
  assert.equal(a1.ok, true);
  if (!a1.ok) return;

  // 동일 셀 중복 선점 차단
  const b1 = await store.acquire({ lockKey: key, ownerId: 'worker-B', ttlMs: 1000, nowMs: 1500 });
  assert.equal(b1.ok, false);

  // 임대 갱신
  const renew = await store.renew({
    lockKey: key,
    ownerId: 'worker-A',
    fencingToken: a1.lock.fencingToken,
    ttlMs: 1000,
    nowMs: 1800,
  });
  assert.equal(renew.ok, true);

  // 만료(2800ms 이후) 후 worker-B가 새 fencingToken으로 선점
  const b2 = await store.acquire({ lockKey: key, ownerId: 'worker-B', ttlMs: 2000, nowMs: 3000 });
  assert.equal(b2.ok, true);
  if (!b2.ok) return;
  assert.ok(b2.lock.fencingToken > a1.lock.fencingToken);

  // 뒤늦게 완료된 worker-A의 쓰기는 STALE_FENCING_TOKEN으로 거부됨
  let staleWritten = false;
  const staleCommit = await commitWithFencing(
    store,
    { lockKey: key, ownerId: 'worker-A', fencingToken: a1.lock.fencingToken, nowMs: 3100 },
    async () => {
      staleWritten = true;
    }
  );
  assert.equal(staleCommit.ok, false);
  assert.equal(staleWritten, false);
});

test('G8 쿼터 관리: KST 기준 일일 초기화, Cron 2,000 예약 보호, 외부 헤더 보수적 정합, 429/5xx 분류', () => {
  const qm = new CentralMolitQuotaManager(10_000, 2_000);
  const day1 = Date.UTC(2026, 11, 6, 16, 0, 0); // 2026-12-07 01:00 KST

  // 외부 헤더가 내부 계산보다 작으면 보수적으로 더 작은 값 채택
  qm.reconcileProviderHeader({ providerRemaining: 2_005, nowMs: day1 });
  assert.equal(qm.getEffectiveRemaining(day1), 2_005);

  // BACKFILL은 2,000 예약선 보호: 5회는 가능, 6회째는 차단
  assert.equal(qm.reserve({ priority: 'BACKFILL', calls: 5, nowMs: day1 }).ok, true);
  const blocked = qm.reserve({ priority: 'BACKFILL', calls: 1, nowMs: day1 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'QUOTA_RESERVE_PROTECTED');

  // CRON은 보호 예약 2,000 내에서 우선 배정 가능
  assert.equal(qm.reserve({ priority: 'CRON', calls: 100, nowMs: day1 }).ok, true);

  // 다음 KST 날짜로 넘어가면 자동 초기화
  const day2 = day1 + 24 * 60 * 60 * 1000;
  assert.equal(qm.getEffectiveRemaining(day2), 10_000);

  assert.deepEqual(qm.classifyHttpFailure(429), {
    retryable: true,
    stopRun: true,
    reason: 'RATE_LIMITED_429',
  });
  assert.deepEqual(qm.classifyHttpFailure(503), {
    retryable: true,
    stopRun: false,
    reason: 'UPSTREAM_5XX',
  });
});

test('G8 작업 큐: 서로 다른 지역 병렬 선점, 실패 후 체크포인트 재개, Cron 멱등성', async () => {
  const lockStore = new InMemoryDistributedLockStore();
  const quota = new CentralMolitQuotaManager(10_000, 2_000);
  const queue = new InMemorySyncTaskQueue();
  const nowMs = Date.UTC(2026, 11, 7, 1, 0, 0);

  queue.enqueue({ dataset: 'SALE', lawdCd: '41500', dealYmd: '202611', priority: 'CRON' });
  queue.enqueue({ dataset: 'SALE', lawdCd: '41250', dealYmd: '202611', priority: 'CRON' });
  // 동일 키 재등록 시 중복 생성 없음 (멱등성)
  queue.enqueue({ dataset: 'SALE', lawdCd: '41500', dealYmd: '202611', priority: 'CRON' });

  const c1 = await queue.claimNextTask({ lockStore, quotaManager: quota, ownerId: 'w1', nowMs });
  const c2 = await queue.claimNextTask({ lockStore, quotaManager: quota, ownerId: 'w2', nowMs });
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  if (!c1.ok || !c2.ok) return;
  assert.notEqual(c1.task.lawdCd, c2.task.lawdCd);

  // w1 실패 시 부분 체크포인트 저장 및 backoff
  await queue.failTaskWithBackoff({
    lockStore,
    taskKey: c1.task.taskKey,
    lockKey: c1.lockKey,
    ownerId: 'w1',
    fencingToken: c1.fencingToken,
    nowMs,
    error: 'UPSTREAM_503',
    partialCheckpoint: { lastPage: 2, fetched: 2000, inserted: 1500 },
    backoffMs: 10_000,
  });

  // backoff 이전에는 재선점 불가
  const tooEarly = await queue.claimNextTask({ lockStore, quotaManager: quota, ownerId: 'w3', nowMs: nowMs + 5_000 });
  assert.equal(tooEarly.ok, false);

  // backoff 이후 재개 시 이전 체크포인트 유지 후 완료
  const resumed = await queue.claimNextTask({ lockStore, quotaManager: quota, ownerId: 'w3', nowMs: nowMs + 15_000 });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.task.checkpoint.lastPage, 2);

  const done = await queue.completeTaskWithFencing({
    lockStore,
    taskKey: resumed.task.taskKey,
    lockKey: resumed.lockKey,
    ownerId: 'w3',
    fencingToken: resumed.fencingToken,
    nowMs: nowMs + 16_000,
    finalStatus: 'COMPLETE',
    checkpoint: { lastPage: 3, fetched: 2450, inserted: 1950, updated: 0 },
  });
  assert.equal(done.ok, true);
  assert.equal(queue.getTask(resumed.task.taskKey)?.status, 'COMPLETE');
});
