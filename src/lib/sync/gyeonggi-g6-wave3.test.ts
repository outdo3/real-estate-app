import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGyeonggiG6Wave3Plan,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  GYEONGGI_WAVE3_DISTRICTS,
  validateSurgicalRollbackManifest,
} from './gyeonggi-g2-plan';
import {
  GYEONGGI_WAVE1_PUBLIC_ENABLED,
  GYEONGGI_WAVE2_PUBLIC_ENABLED,
  GYEONGGI_WAVE3_PUBLIC_ENABLED,
  GYEONGGI_WAVE3_LAWDCDS,
  buildLawdCdEnablementMap,
  GYEONGGI_8_OPEN,
  SEOUL_17_OPEN,
  resolveGyeonggiExpansionLawdCds,
} from '../region/enablement';
import { runGyeonggiG2DryRun } from '../../../scripts/gyeonggi-g2-dryrun';

test('G6 Wave 3 대상 8개 지역은 기존 72개 운영 지역(경기 31/서울 25/부산 16)과 겹치지 않는다', () => {
  const expectedWave3 = [
    '41220', // 평택시
    '41271', // 안산시 상록구
    '41273', // 안산시 단원구
    '41310', // 구리시
    '41370', // 오산시
    '41480', // 파주시
    '41610', // 광주시
    '41630', // 양주시
  ];
  assert.deepEqual([...GYEONGGI_WAVE3_DISTRICTS].sort(), expectedWave3.sort());

  const protectedSet = new Set<string>([
    ...GYEONGGI_EXISTING_8_DISTRICTS,
    ...GYEONGGI_WAVE1_DISTRICTS,
    ...GYEONGGI_WAVE2_DISTRICTS,
    ...GYEONGGI_WAVE2_BH_DISTRICTS,
  ]);
  for (const code of GYEONGGI_WAVE3_DISTRICTS) {
    assert.equal(protectedSet.has(code), false, `${code} must not overlap live 31 Gyeonggi units`);
  }
});

test('G6-LIVE: Wave 3(8개 지역)는 Production 스위치가 켜지면 app/search/map/detail만 열리고 sitemap/seoIndex/stats 및 Wave 4는 닫힌다', () => {
  assert.equal(GYEONGGI_WAVE3_PUBLIC_ENABLED, true);
  assert.equal(GYEONGGI_WAVE3_LAWDCDS.length, 8);
  const prodList = resolveGyeonggiExpansionLawdCds(
    'production',
    undefined,
    undefined,
    GYEONGGI_WAVE1_PUBLIC_ENABLED,
    GYEONGGI_WAVE2_PUBLIC_ENABLED,
    GYEONGGI_WAVE3_PUBLIC_ENABLED
  );
  const previewDefaultList = resolveGyeonggiExpansionLawdCds('preview', undefined, undefined, false, false, false);
  const map = buildLawdCdEnablementMap({
    seoulBeta: true,
    gyeonggiBeta: GYEONGGI_8_OPEN,
    seoul17Open: SEOUL_17_OPEN,
    gyeonggiExpansionLawdCds: prodList,
  });

  for (const code of GYEONGGI_WAVE3_DISTRICTS) {
    assert.equal(prodList.includes(code), true, `${code} must be ON in Production when Wave 3 switch enabled`);
    assert.equal(previewDefaultList.includes(code), false, `${code} must stay OFF in default Preview`);
    assert.equal(map[code].app, true);
    assert.equal(map[code].search, true);
    assert.equal(map[code].map, true);
    assert.equal(map[code].detail, true);
    assert.equal(map[code].sitemap, false);
    assert.equal(map[code].seoIndex, false);
    assert.equal(map[code].stats, false);
    assert.equal(map[code].report, false);
    assert.equal(map[code].supply, false);
  }
  for (const wave4Code of ['41250', '41500', '41550', '41650', '41670', '41800', '41820', '41830']) {
    assert.equal(prodList.includes(wave4Code), false, `Wave 4 (${wave4Code}) must stay OFF in Production`);
  }
});

test('buildGyeonggiG6Wave3Plan이 Wave 3 셀 수·호출량·품질 가드를 정확히 산출한다', () => {
  const plan = buildGyeonggiG6Wave3Plan({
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

test('G6 Wave 3 드라이런은 쓰기 0을 보장하고 승인 없는 --apply를 하드 차단한다', () => {
  const report = runGyeonggiG2DryRun(['--wave=wave3'], {});
  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.dbWritesExecuted, 0);
  assert.equal(report.molitCallsExecuted, 0);
  assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
  assert.equal(report.scopeAlignment.saleWave1Ok, true);
  assert.equal(report.scopeAlignment.rentWave1Ok, true);
  assert.equal(report.scopeAlignment.districtCount, 8);
  assert.equal(report.rollbackSelfTestOk, true);
  assert.throws(() => runGyeonggiG2DryRun(['--wave=wave3', '--apply'], {}), /BLOCKED_FOR_APPLY/);
});

test('Surgical Rollback 검증은 Wave 3(41220)를 허용하고 기존 운영구(경기8/서울/부산)를 거부한다', () => {
  assert.equal(
    validateSurgicalRollbackManifest({ runId: 'g6-wave3-001', lawdCd: '41220', insertedNaturalKeys: ['k1'] }).ok,
    true
  );
  for (const protectedCode of ['41111', '11110', '26350']) {
    assert.equal(
      validateSurgicalRollbackManifest({ runId: 'g6-wave3-001', lawdCd: protectedCode, insertedNaturalKeys: ['k1'] }).ok,
      false
    );
  }
});
