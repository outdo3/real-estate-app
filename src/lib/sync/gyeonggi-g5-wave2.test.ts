import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGyeonggiG5Wave2Plan,
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  validateSurgicalRollbackManifest,
} from './gyeonggi-g2-plan';
import {
  GYEONGGI_WAVE1_PUBLIC_ENABLED,
  GYEONGGI_WAVE2_PUBLIC_ENABLED,
  GYEONGGI_WAVE2_LAWDCDS,
  buildLawdCdEnablementMap,
  GYEONGGI_8_OPEN,
  SEOUL_17_OPEN,
  resolveGyeonggiExpansionLawdCds,
} from '../region/enablement';
import { runGyeonggiG2DryRun } from '../../../scripts/gyeonggi-g2-dryrun';

test('G5 Wave 2 활성 7개 및 부천·화성 7개 구는 기존 경기 8구 및 Wave 1과 겹치지 않는다', () => {
  const expectedActive7 = [
    '41281', // 고양시 덕양구
    '41360', // 남양주시
    '41390', // 시흥시
    '41410', // 군포시
    '41430', // 의왕시
    '41461', // 용인시 처인구
    '41570', // 김포시
  ];
  const expectedBh7 = [
    '41192', // 부천시 원미구
    '41194', // 부천시 소사구
    '41196', // 부천시 오정구
    '41591', // 화성시 만세구
    '41593', // 화성시 효행구
    '41595', // 화성시 병점구
    '41597', // 화성시 동탄구
  ];
  assert.deepEqual([...GYEONGGI_WAVE2_DISTRICTS].sort(), expectedActive7.sort());
  assert.deepEqual([...GYEONGGI_WAVE2_BH_DISTRICTS].sort(), expectedBh7.sort());

  const protectedSet = new Set<string>([
    ...GYEONGGI_EXISTING_8_DISTRICTS,
    ...GYEONGGI_WAVE1_DISTRICTS,
  ]);
  for (const code of [...GYEONGGI_WAVE2_DISTRICTS, ...GYEONGGI_WAVE2_BH_DISTRICTS]) {
    assert.equal(protectedSet.has(code), false, `${code} must not overlap existing 8 or Wave 1`);
  }
});

test('G5-LIVE: Wave 2(7+7)는 Production 스위치가 켜지면 app/search/map/detail만 열리고 sitemap/seoIndex/stats는 닫힌다', () => {
  assert.equal(GYEONGGI_WAVE2_PUBLIC_ENABLED, true);
  assert.equal(GYEONGGI_WAVE2_LAWDCDS.length, 14);
  const prodList = resolveGyeonggiExpansionLawdCds(
    'production',
    undefined,
    undefined,
    GYEONGGI_WAVE1_PUBLIC_ENABLED,
    GYEONGGI_WAVE2_PUBLIC_ENABLED
  );
  const previewDefaultList = resolveGyeonggiExpansionLawdCds('preview', undefined, undefined, false, false);
  const map = buildLawdCdEnablementMap({
    seoulBeta: true,
    gyeonggiBeta: GYEONGGI_8_OPEN,
    seoul17Open: SEOUL_17_OPEN,
    gyeonggiExpansionLawdCds: prodList,
  });

  for (const code of [...GYEONGGI_WAVE2_DISTRICTS, ...GYEONGGI_WAVE2_BH_DISTRICTS]) {
    assert.equal(prodList.includes(code), true, `${code} must be ON in Production`);
    assert.equal(previewDefaultList.includes(code), false, `${code} must stay OFF in default Preview`);
    assert.equal(map[code].app, true);
    assert.equal(map[code].search, true);
    assert.equal(map[code].map, true);
    assert.equal(map[code].detail, true);
    assert.equal(map[code].sitemap, false);
    assert.equal(map[code].seoIndex, false);
    assert.equal(map[code].stats, false);
    assert.equal(map[code].report, false);
  }
  // Wave 3/4 remains OFF in Production
  assert.equal(prodList.includes('41480'), false, 'Wave 3/4 (41480 파주시) must stay OFF in Production');
});

test('buildGyeonggiG5Wave2Plan이 Wave 2 셀 수·호출량·품질 가드를 정확히 산출한다', () => {
  const plan = buildGyeonggiG5Wave2Plan({
    asOfYm: '202612',
    saleFromYm: '200601',
    rentMonths: 24,
  });

  assert.equal(plan.wave1Districts.length, 7);
  assert.equal(plan.stages.length, 2); // Sale(+Master 동시 시딩) + Rent
  assert.equal(plan.stages[0].totalCells, 7 * 252); // 1,764
  assert.equal(plan.stages[1].totalCells, 7 * 24); // 168
  assert.equal(plan.totalKakaoCalls, 0);
  assert.equal(plan.qualityGuard.scoreV2Coverage, 'NOT_COVERED');
  assert.equal(plan.qualityGuard.schoolZoneCoverage, 'NOT_COVERED');
});

test('G5 Wave 2 및 부천·화성 드라이런은 쓰기 0을 보장하고 승인 없는 --apply를 차단한다', () => {
  for (const w of ['--wave=wave2', '--wave=wave2-bh']) {
    const report = runGyeonggiG2DryRun([w], {});
    assert.equal(report.mode, 'DRY_RUN');
    assert.equal(report.dbWritesExecuted, 0);
    assert.equal(report.molitCallsExecuted, 0);
    assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
    assert.equal(report.scopeAlignment.saleWave1Ok, true);
    assert.equal(report.scopeAlignment.rentWave1Ok, true);
    assert.equal(report.rollbackSelfTestOk, true);
    assert.throws(() => runGyeonggiG2DryRun([w, '--apply'], {}), /BLOCKED_FOR_APPLY/);
  }
});

test('Surgical Rollback 검증은 Wave 2(41597 포함)를 허용하고 기존 경기 8구/서울/부산을 거부한다', () => {
  assert.equal(
    validateSurgicalRollbackManifest({
      runId: 'g5-wave2-001',
      lawdCd: '41597',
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
