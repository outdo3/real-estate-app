import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGyeonggiG7Wave4Plan,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  GYEONGGI_WAVE3_DISTRICTS,
  GYEONGGI_WAVE4_DISTRICTS,
  validateSurgicalRollbackManifest,
} from './gyeonggi-g2-plan';
import {
  GYEONGGI_WAVE1_PUBLIC_ENABLED,
  GYEONGGI_WAVE2_PUBLIC_ENABLED,
  GYEONGGI_WAVE3_PUBLIC_ENABLED,
  GYEONGGI_WAVE4_PUBLIC_ENABLED,
  GYEONGGI_WAVE4_LAWDCDS,
  buildLawdCdEnablementMap,
  GYEONGGI_8_OPEN,
  SEOUL_17_OPEN,
  resolveGyeonggiExpansionLawdCds,
} from '../region/enablement';
import { runGyeonggiG2DryRun } from '../../../scripts/gyeonggi-g2-dryrun';

test('G7 Wave 4 대상 8개 지역은 기존 80개 운영 지역(경기 39/서울 25/부산 16)과 겹치지 않는다', () => {
  const expectedWave4 = [
    '41250', // 동두천시
    '41500', // 이천시
    '41550', // 안성시
    '41650', // 포천시
    '41670', // 여주시
    '41800', // 연천군
    '41820', // 가평군
    '41830', // 양평군
  ];
  assert.deepEqual([...GYEONGGI_WAVE4_DISTRICTS].sort(), expectedWave4.sort());

  const protectedSet = new Set<string>([
    ...GYEONGGI_EXISTING_8_DISTRICTS,
    ...GYEONGGI_WAVE1_DISTRICTS,
    ...GYEONGGI_WAVE2_DISTRICTS,
    ...GYEONGGI_WAVE2_BH_DISTRICTS,
    ...GYEONGGI_WAVE3_DISTRICTS,
  ]);
  for (const code of GYEONGGI_WAVE4_DISTRICTS) {
    assert.equal(protectedSet.has(code), false, `${code} must not overlap live 39 Gyeonggi units`);
  }
});

test('G7-LIVE: Wave 4(8개 지역)는 Production 스위치가 켜지면 app/search/map/detail만 열리고 sitemap/seoIndex/stats는 닫힌다', () => {
  assert.equal(GYEONGGI_WAVE4_PUBLIC_ENABLED, true);
  const prodList = resolveGyeonggiExpansionLawdCds(
    'production',
    undefined,
    undefined,
    GYEONGGI_WAVE1_PUBLIC_ENABLED,
    GYEONGGI_WAVE2_PUBLIC_ENABLED,
    GYEONGGI_WAVE3_PUBLIC_ENABLED,
    GYEONGGI_WAVE4_PUBLIC_ENABLED
  );
  const previewDefaultList = resolveGyeonggiExpansionLawdCds('preview', undefined, undefined, false, false, false, false);
  const prodMap = buildLawdCdEnablementMap({
    seoulBeta: true,
    gyeonggiBeta: GYEONGGI_8_OPEN,
    seoul17Open: SEOUL_17_OPEN,
    gyeonggiExpansionLawdCds: prodList,
  });

  for (const code of GYEONGGI_WAVE4_LAWDCDS) {
    assert.equal(prodList.includes(code), true, `${code} must be ON in Production`);
    assert.equal(previewDefaultList.includes(code), false, `${code} must stay OFF in default Preview`);
    assert.equal(prodMap[code].app, true);
    assert.equal(prodMap[code].search, true);
    assert.equal(prodMap[code].map, true);
    assert.equal(prodMap[code].detail, true);
    assert.equal(prodMap[code].stats, false);
    assert.equal(prodMap[code].report, false);
    assert.equal(prodMap[code].supply, false);
    assert.equal(prodMap[code].sitemap, false);
    assert.equal(prodMap[code].seoIndex, false);
  }
});

test('buildGyeonggiG7Wave4Plan이 Wave 4 셀 수·호출량·품질 가드를 정확히 산출한다', () => {
  const plan = buildGyeonggiG7Wave4Plan({
    asOfYm: '202612',
    saleFromYm: '200601',
    rentMonths: 24,
  });

  assert.equal(plan.wave1Districts.length, 8);
  assert.equal(plan.stages.length, 2);
  assert.equal(plan.stages[0].totalCells, 8 * 252); // 2,016
  assert.equal(plan.stages[1].totalCells, 8 * 24); // 192
  assert.equal(plan.totalKakaoCalls, 0);
  assert.equal(plan.qualityGuard.scoreV2Coverage, 'NOT_COVERED');
  assert.equal(plan.qualityGuard.schoolZoneCoverage, 'NOT_COVERED');
});

test('G7 Wave 4 드라이런은 쓰기 0을 보장하고 승인 없는 --apply를 하드 차단한다', () => {
  const report = runGyeonggiG2DryRun(['--wave=wave4'], {});
  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.dbWritesExecuted, 0);
  assert.equal(report.molitCallsExecuted, 0);
  assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
  assert.equal(report.scopeAlignment.saleWave1Ok, true);
  assert.equal(report.scopeAlignment.rentWave1Ok, true);
  assert.equal(report.scopeAlignment.districtCount, 8);
  assert.equal(report.rollbackSelfTestOk, true);
  assert.throws(() => runGyeonggiG2DryRun(['--wave=wave4', '--apply'], {}), /BLOCKED_FOR_APPLY/);
});

test('Surgical Rollback 검증은 Wave 4(41500)를 허용하고 기존 운영구(경기8/서울/부산)를 거부한다', () => {
  assert.equal(
    validateSurgicalRollbackManifest({ runId: 'g7-wave4-001', lawdCd: '41500', insertedNaturalKeys: ['k1'] }).ok,
    true
  );
  for (const protectedCode of ['41111', '11110', '26350']) {
    assert.equal(
      validateSurgicalRollbackManifest({ runId: 'g7-wave4-001', lawdCd: protectedCode, insertedNaturalKeys: ['k1'] }).ok,
      false
    );
  }
});
