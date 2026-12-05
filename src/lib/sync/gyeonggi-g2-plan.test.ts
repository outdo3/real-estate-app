import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGyeonggiG2Wave1Plan,
  filterPendingCells,
  generateYmRange,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  shiftYm,
  validateSurgicalRollbackManifest,
} from './gyeonggi-g2-plan';
import { runGyeonggiG2DryRun } from '../../../scripts/gyeonggi-g2-dryrun';

test('Wave 1 대상은 9개 고정 지역이며 기존 경기 8개 공개구와 겹치지 않는다', () => {
  const expected = [
    '41135',
    '41171',
    '41173',
    '41285',
    '41287',
    '41290',
    '41450',
    '41463',
    '41465',
  ];
  assert.deepEqual([...GYEONGGI_WAVE1_DISTRICTS].sort(), expected.sort());
  assert.equal(GYEONGGI_EXISTING_8_DISTRICTS.length, 8);
  const existingSet = new Set<string>(GYEONGGI_EXISTING_8_DISTRICTS);
  for (const code of GYEONGGI_WAVE1_DISTRICTS) {
    assert.equal(existingSet.has(code), false, `${code} must not overlap existing 8`);
  }
});

test('generateYmRange 및 shiftYm이 연도 경계를 정확히 계산한다', () => {
  assert.equal(shiftYm('202612', -23), '202501');
  const months24 = generateYmRange('202501', '202612');
  assert.equal(months24.length, 24);
  assert.equal(months24[0], '202501');
  assert.equal(months24[23], '202612');

  const fullSale = generateYmRange('200601', '202612');
  assert.equal(fullSale.length, 252);
});

test('buildGyeonggiG2Wave1Plan이 단계별 셀/호출량/품질 가드를 정확히 산출한다', () => {
  const plan = buildGyeonggiG2Wave1Plan({
    asOfYm: '202612',
    saleFromYm: '200601',
    rentMonths: 24,
    includeExisting8RentSupplement: true,
  });

  assert.equal(plan.wave1Districts.length, 9);
  assert.equal(plan.stages.length, 4);

  const master = plan.stages.find((s) => s.stageId === 'MASTER_SEED')!;
  const sale = plan.stages.find((s) => s.stageId === 'SALE_BACKFILL')!;
  const rent = plan.stages.find((s) => s.stageId === 'RENT_BACKFILL')!;
  const g8Rent = plan.stages.find((s) => s.stageId === 'GYEONGGI8_RENT_SUPPLEMENT')!;

  assert.equal(master.totalCells, 9 * 24); // 216
  assert.equal(sale.totalCells, 9 * 252); // 2268
  assert.equal(rent.totalCells, 9 * 24); // 216
  assert.equal(g8Rent.totalCells, 8 * 24); // 192

  assert.equal(plan.totalKakaoCalls, 0);
  assert.ok(plan.totalWave1MolitCallsUpperBound >= plan.totalWave1MolitCallsNormal);
  assert.equal(plan.qualityGuard.exactCoordCountExpectedAfterG2, 0);
  assert.equal(plan.qualityGuard.scoreV2Coverage, 'NOT_COVERED');
  assert.equal(plan.qualityGuard.schoolZoneCoverage, 'NOT_COVERED');
  assert.equal(plan.qualityGuard.publicExposureDefault, 'DISABLED_BY_DEFAULT');
  assert.equal(plan.rollbackContract.forbidPrefixDelete, true);
});

test('Checkpoint/Resume 필터는 COMPLETE 셀만 건너뛰고 미완료 셀을 유지한다', () => {
  const cells = [
    { lawdCd: '41135', dealYmd: '202611' },
    { lawdCd: '41135', dealYmd: '202612' },
    { lawdCd: '41465', dealYmd: '202612' },
  ];
  const completed = new Set(['41135:202611']);
  const pending = filterPendingCells(cells, completed);
  assert.deepEqual(pending, [
    { lawdCd: '41135', dealYmd: '202612' },
    { lawdCd: '41465', dealYmd: '202612' },
  ]);
});

test('Surgical Rollback 검증은 Wave 1 외 보호 지역(경기 8개구/서울/부산)을 거부한다', () => {
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g2-wave1-001',
      lawdCd: '41135',
      insertedNaturalKeys: ['k1'],
    }).ok,
    true
  );
  // 기존 경기 공개구(수원 장안 41111) 거부
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g2-wave1-001',
      lawdCd: '41111',
      insertedNaturalKeys: ['k1'],
    }).ok,
    false
  );
  // 서울/부산 거부
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g2-wave1-001',
      lawdCd: '11680',
      insertedNaturalKeys: ['k1'],
    }).ok,
    false
  );
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g2-wave1-001',
      lawdCd: '26440',
      insertedNaturalKeys: ['k1'],
    }).ok,
    false
  );
});

test('드라이런 드라이버는 쓰기 0을 보장하고 승인 없는 --apply를 하드 차단한다', () => {
  const report = runGyeonggiG2DryRun([], {});
  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.dbWritesExecuted, 0);
  assert.equal(report.molitCallsExecuted, 0);
  assert.equal(report.kakaoCallsExecuted, 0);
  assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
  assert.equal(report.scopeAlignment.saleWave1Ok, true);
  assert.equal(report.scopeAlignment.rentWave1Ok, true);
  assert.equal(report.rollbackSelfTestOk, true);

  assert.throws(() => runGyeonggiG2DryRun(['--apply'], {}), /BLOCKED_FOR_APPLY/);
});
