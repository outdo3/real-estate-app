import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGyeonggiG5Wave2Plan,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  validateSurgicalRollbackManifest,
} from './gyeonggi-g2-plan';
import {
  GYEONGGI_WAVE1_PUBLIC_ENABLED,
  resolveGyeonggiExpansionLawdCds,
} from '../region/enablement';
import { runGyeonggiG2DryRun } from '../../../scripts/gyeonggi-g2-dryrun';

test('G5 Wave 2 대상은 9개 고정 지역이며 기존 경기 8구 및 Wave 1과 겹치지 않는다', () => {
  const expected = [
    '41190', // 부천시
    '41281', // 고양시 덕양구
    '41360', // 남양주시
    '41390', // 시흥시
    '41410', // 군포시
    '41430', // 의왕시
    '41461', // 용인시 처인구
    '41570', // 김포시
    '41590', // 화성시
  ];
  assert.deepEqual([...GYEONGGI_WAVE2_DISTRICTS].sort(), expected.sort());

  const protectedSet = new Set<string>([
    ...GYEONGGI_EXISTING_8_DISTRICTS,
    ...GYEONGGI_WAVE1_DISTRICTS,
  ]);
  for (const code of GYEONGGI_WAVE2_DISTRICTS) {
    assert.equal(protectedSet.has(code), false, `${code} must not overlap existing 8 or Wave 1`);
  }
});

test('G5 Wave 2는 Production과 기본 Preview에서 비공개(OFF) 상태를 유지한다', () => {
  const prodList = resolveGyeonggiExpansionLawdCds(
    'production',
    undefined,
    undefined,
    GYEONGGI_WAVE1_PUBLIC_ENABLED
  );
  const previewDefaultList = resolveGyeonggiExpansionLawdCds('preview', undefined, undefined, false);

  for (const code of GYEONGGI_WAVE2_DISTRICTS) {
    assert.equal(prodList.includes(code), false, `${code} must stay OFF in Production`);
    assert.equal(previewDefaultList.includes(code), false, `${code} must stay OFF in default Preview`);
  }
});

test('buildGyeonggiG5Wave2Plan이 Wave 2 셀 수·호출량·품질 가드를 정확히 산출한다', () => {
  const plan = buildGyeonggiG5Wave2Plan({
    asOfYm: '202612',
    saleFromYm: '200601',
    rentMonths: 24,
  });

  assert.equal(plan.wave1Districts.length, 9);
  assert.equal(plan.stages.length, 2); // Sale(+Master 동시 시딩) + Rent
  assert.equal(plan.stages[0].totalCells, 9 * 252); // 2,268
  assert.equal(plan.stages[1].totalCells, 9 * 24); // 216
  assert.equal(plan.totalKakaoCalls, 0);
  assert.equal(plan.qualityGuard.scoreV2Coverage, 'NOT_COVERED');
  assert.equal(plan.qualityGuard.schoolZoneCoverage, 'NOT_COVERED');
});

test('G5 Wave 2 드라이런은 쓰기 0을 보장하고 승인 없는 --apply를 차단한다', () => {
  const report = runGyeonggiG2DryRun(['--wave=wave2'], {});
  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.dbWritesExecuted, 0);
  assert.equal(report.molitCallsExecuted, 0);
  assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
  assert.equal(report.scopeAlignment.saleWave1Ok, true);
  assert.equal(report.scopeAlignment.rentWave1Ok, true);
  assert.equal(report.rollbackSelfTestOk, true);

  assert.throws(() => runGyeonggiG2DryRun(['--wave=wave2', '--apply'], {}), /BLOCKED_FOR_APPLY/);
});

test('Surgical Rollback 검증은 Wave 2를 허용하고 기존 경기 8구/서울/부산을 거부한다', () => {
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g5-wave2-001',
      lawdCd: '41590',
      insertedNaturalKeys: ['k1'],
    }).ok,
    true
  );
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g5-wave2-001',
      lawdCd: '41111',
      insertedNaturalKeys: ['k1'],
    }).ok,
    false
  );
});
