import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractIncheonAptSeqPrefix,
  INCHEON_ALL_11_DISTRICTS,
  INCHEON_DUPLICATE_DONG_NAMES,
  INCHEON_EXPANSION_LAWDCDS,
  INCHEON_LEGACY_PRE_202607_CODES,
  INCHEON_WAVE1_STABLE_DISTRICTS,
  INCHEON_WAVE2_REORG_NEW_DISTRICTS,
  resolveIncheonCanonicalDistrict,
} from '../region/incheon-ic1-readiness';
import {
  assertNoOverlappingReorgWindows,
  buildIncheonIc1AllPlan,
  buildIncheonIc1Wave1Plan,
  buildIncheonIc1Wave2Plan,
  expandIncheonStageCells,
  validateIncheonRollbackManifest,
} from './incheon-ic1-plan';
import { runIncheonIc1DryRun } from '../../../scripts/incheon-ic1-dryrun';

test('인천 IC1: 2군 9구 11개 지역 및 개편 전 3개 코드 구성이 정확하다', () => {
  assert.equal(INCHEON_WAVE1_STABLE_DISTRICTS.length, 7);
  assert.equal(INCHEON_WAVE2_REORG_NEW_DISTRICTS.length, 4);
  assert.equal(INCHEON_ALL_11_DISTRICTS.length, 11);
  assert.equal(INCHEON_LEGACY_PRE_202607_CODES.length, 3);
  assert.equal(INCHEON_EXPANSION_LAWDCDS.length, 0);
});

test('인천 IC1: 2026-07-01 행정구역 개편 과거 거래 연결 규칙을 정확히 해석한다', () => {
  // 종전 동구 -> 제물포구
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28140' }), '28125');
  // 종전 중구 -> 영종/제물포 분기
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28110', dong: '운서동' }), '28155');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28110', dong: '신흥동1가' }), '28125');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28110', dong: '미상동' }), null);
  // 종전 서구 -> 검단/서해 분기
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28260', dong: '원당동' }), '28290');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28260', dong: '청라동' }), '28275');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28260', dong: '' }), null);
});

test('인천 IC1: Wave 1(1,932셀) + Wave 2(840셀) = 2,772셀 계획과 중복 0을 보장한다', () => {
  const w1 = buildIncheonIc1Wave1Plan();
  const w2 = buildIncheonIc1Wave2Plan();
  const all = buildIncheonIc1AllPlan();

  assert.equal(w1.totalCells, 7 * 252 + 7 * 24);
  assert.equal(w2.totalCells, (3 * 246 + 4 * 6) + (3 * 18 + 4 * 6));
  assert.equal(all.totalCells, 2772);

  const saleCells = expandIncheonStageCells(all.stages[0]);
  const rentCells = expandIncheonStageCells(all.stages[1]);
  assert.equal(saleCells.length, 7 * 252 + 3 * 246 + 4 * 6);
  assert.equal(rentCells.length, 7 * 24 + 3 * 18 + 4 * 6);
});

test('인천 IC1: Surgical Rollback 가드는 기존 부산·서울·경기를 거부하고 인천만 허용한다', () => {
  assert.equal(
    validateIncheonRollbackManifest({ runId: 'ic1-test-1', lawdCd: '28185', insertedNaturalKeys: ['k1'] }).ok,
    true
  );
  assert.equal(
    validateIncheonRollbackManifest({ runId: 'ic1-test-2', lawdCd: '28110', insertedNaturalKeys: ['k1'] }).ok,
    true
  );
  assert.equal(
    validateIncheonRollbackManifest({ runId: 'ic1-test-3', lawdCd: '26350', insertedNaturalKeys: ['k1'] }).ok,
    false
  );
  assert.equal(
    validateIncheonRollbackManifest({ runId: 'ic1-test-4', lawdCd: '41500', insertedNaturalKeys: ['k1'] }).ok,
    false
  );
});

test('인천 IC1: Dry-Run은 DB 쓰기 0 / API 호출 0 / 공개 0 및 --apply 차단을 보장한다', () => {
  const report = runIncheonIc1DryRun(['--wave=all'], {});
  assert.equal(report.mode, 'DRY_RUN');
  assert.equal(report.dbWritesExecuted, 0);
  assert.equal(report.molitCallsExecuted, 0);
  assert.equal(report.kakaoCallsExecuted, 0);
  assert.equal(report.publicExposureCheck.isDisabledByDefault, true);
  assert.equal(report.expandedCellCounts.totalCells, 2772);
  assert.equal(report.rollbackSelfTestOk, true);

  assert.throws(() => runIncheonIc1DryRun(['--wave=wave1', '--apply'], {}), /BLOCKED_FOR_APPLY/);
});

test('인천 IC2: 중복 법정동(금곡동)·신규 추가 법정동(검암동) 및 aptSeq 접두사 호환성을 검증한다', () => {
  assert.ok(INCHEON_DUPLICATE_DONG_NAMES.includes('금곡동'));
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28260', dong: '검암동' }), '28275');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28140', dong: '금곡동' }), '28125');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '28260', dong: '금곡동' }), '28290');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: '99999', dong: '금곡동' }), null);

  const legacyPrefix = extractIncheonAptSeqPrefix('28110-412');
  assert.equal(legacyPrefix, '28110');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: legacyPrefix!, dong: '운서동' }), '28155');
  assert.equal(resolveIncheonCanonicalDistrict({ lawdCd: legacyPrefix!, dong: '신포동' }), '28125');
});

test('인천 IC2: 개편 전후 월 창 비겹침과 지역별 예상 셀·호출량 합산을 검증한다', () => {
  const all = buildIncheonIc1AllPlan();
  assert.equal(assertNoOverlappingReorgWindows(all), true);
  assert.equal(all.perDistrictEstimates.length, 14); // 7 wave1 + 3 legacy + 4 new

  const sumCells = all.perDistrictEstimates.reduce((acc, d) => acc + d.totalCells, 0);
  assert.equal(sumCells, all.totalCells);
});

