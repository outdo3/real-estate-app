// GYEONGGI_EXPANSION_G1 — 경기도 전체 확장 기반(42개 leaf 시군구, 기본 OFF, 설정 기반 opt-in,
// 매매/전월세 수집 샤드, 데이터 완전성 평가기) 및 서울25·부산16·경기8 회귀 테스트.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GYEONGGI_BETA_LAWDCDS,
  GYEONGGI_EXPANSION_LAWDCDS,
  SEOUL_17_BETA_LAWDCDS,
  SEOUL_BETA_LAWDCDS,
  getRegionEnablement,
  isDbOnlyLawdCd,
  isPublicRegionAllowed,
  publicAllowedLawdCds,
  resolveGyeonggiExpansionLawdCds,
  simulateRegionEnablement,
  type RegionEnablement,
} from './enablement';
import {
  GYEONGGI_ALL_LEAF_LAWDCDS,
  GYEONGGI_EXPANSION_WAVES,
  GYEONGGI_PUBLIC_8_LAWDCDS,
  evaluateGyeonggiDistrictReadiness,
} from './gyeonggi-g1-readiness';
import { REGION_NODES, getMolitLeafRegions, getRegionByLawdCd } from './registry';
import { BUSAN_LAWDCD_16 } from '../rent-verified-range';
import { resolveSaleSyncScope } from '../sync/sale-sync-scope';
import { resolveRentSyncScope } from '../sync/rent-sync-scope';

const ALL_AXES: (keyof RegionEnablement)[] = [
  'app',
  'search',
  'map',
  'detail',
  'report',
  'stats',
  'supply',
  'sitemap',
  'seoIndex',
  'cronSync',
];

const PRIORITY_CANDIDATES = [
  '41135', // 성남시 분당구
  '41465', // 용인시 수지구
  '41463', // 용인시 기흥구
  '41450', // 하남시
  '41290', // 과천시
  '41171', // 안양시 만안구
  '41173', // 안양시 동안구
  '41281', // 고양시 덕양구
  '41285', // 고양시 일산동구
  '41287', // 고양시 일산서구
  '41597', // 화성시 동탄구
  '41360', // 남양주시
  '41570', // 김포시
] as const;

test('1. 경기도 레지스트리 55개 노드(8개 부모 시 + 47개 MOLIT leaf) 및 웨이브 분할 무누락·무중복', () => {
  const ggAll = REGION_NODES.filter((n) => n.sidoCode === '41');
  const ggLeaves = getMolitLeafRegions('41');
  assert.equal(ggAll.length, 55);
  assert.equal(ggLeaves.length, 47);
  assert.equal(GYEONGGI_ALL_LEAF_LAWDCDS.length, 47);

  const waveCodes = [
    ...GYEONGGI_EXPANSION_WAVES.wave1,
    ...GYEONGGI_EXPANSION_WAVES.wave2,
    ...GYEONGGI_EXPANSION_WAVES.wave2BucheonHwaseong,
    ...GYEONGGI_EXPANSION_WAVES.wave3,
    ...GYEONGGI_EXPANSION_WAVES.wave4,
  ];
  assert.equal(waveCodes.length, 39);
  const combined = [...GYEONGGI_PUBLIC_8_LAWDCDS, ...waveCodes];
  assert.equal(new Set(combined).size, 47);
  assert.deepEqual([...combined].sort(), [...GYEONGGI_ALL_LEAF_LAWDCDS].sort());
});

test('2. 기본 상태 보존: 부산 16구, 서울 25구, 경기 기존 8구 정상 유지 및 미공개 34구(분당 등) 전 축 OFF', () => {
  assert.deepEqual([...GYEONGGI_EXPANSION_LAWDCDS], []);

  for (const c of BUSAN_LAWDCD_16) {
    assert.equal(isPublicRegionAllowed(c, 'app'), true, `busan ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'report'), true, `busan report ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'stats'), true, `busan stats ${c}`);
  }

  for (const c of [...SEOUL_BETA_LAWDCDS, ...SEOUL_17_BETA_LAWDCDS]) {
    assert.equal(isPublicRegionAllowed(c, 'app'), true, `seoul ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'detail'), true, `seoul detail ${c}`);
  }

  for (const c of GYEONGGI_BETA_LAWDCDS) {
    assert.equal(isPublicRegionAllowed(c, 'app'), true, `gg8 ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'search'), true, `gg8 search ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'map'), true, `gg8 map ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'detail'), true, `gg8 detail ${c}`);
    assert.equal(isPublicRegionAllowed(c, 'report'), false, `gg8 report ${c}`);
  }

  for (const c of PRIORITY_CANDIDATES) {
    for (const axis of ALL_AXES) {
      assert.equal(isPublicRegionAllowed(c, axis), false, `${c} (${getRegionByLawdCd(c)?.fullName}) ${axis} must be OFF`);
    }
    assert.equal(isDbOnlyLawdCd(c), false, c);
  }

  assert.equal(publicAllowedLawdCds('search').length, 49);
});

test('3. 설정 기반 opt-in(resolveGyeonggiExpansionLawdCds): Preview + 명시 플래그 + 유효 leaf만 통과, Production 차단', () => {
  assert.deepEqual(resolveGyeonggiExpansionLawdCds('production', 'true', '41135,41465'), []);
  assert.deepEqual(resolveGyeonggiExpansionLawdCds('development', 'true', '41135,41465'), []);
  assert.deepEqual(resolveGyeonggiExpansionLawdCds('preview', 'false', '41135,41465'), []);
  assert.deepEqual(resolveGyeonggiExpansionLawdCds('preview', 'true', '41130,41111,99999,41135,41465'), ['41135', '41465']);

  const simBundang = simulateRegionEnablement('41135', {
    seoulBeta: true,
    gyeonggiBeta: true,
    seoul17Open: true,
    gyeonggiExpansionLawdCds: ['41135'],
  });
  assert.equal(simBundang.app, true);
  assert.equal(simBundang.search, true);
  assert.equal(simBundang.map, true);
  assert.equal(simBundang.detail, true);
  assert.equal(simBundang.cronSync, true);
  assert.equal(simBundang.report, false);
  assert.equal(simBundang.stats, false);
  assert.equal(simBundang.supply, false);

  // 다른 미지정 지역(41465 수지구)은 계속 OFF
  const simSuji = simulateRegionEnablement('41465', {
    seoulBeta: true,
    gyeonggiBeta: true,
    seoul17Open: true,
    gyeonggiExpansionLawdCds: ['41135'],
  });
  assert.deepEqual(simSuji, getRegionEnablement('41465'));
  assert.equal(simSuji.app, false);
});

test('4. 매매·전월세 동기화 스코프: 부산 기본값 보존, 경기 wave1~4 샤드(<= 9구) 호환', () => {
  assert.deepEqual(resolveSaleSyncScope(null), { ok: true, scope: 'busan', lawdCds: undefined });
  assert.deepEqual(resolveRentSyncScope(null), { ok: true, scope: 'busan', lawdCds: undefined });

  for (const w of ['gyeonggi-wave1', 'gyeonggi-wave2', 'gyeonggi-wave3', 'gyeonggi-wave4'] as const) {
    const sale = resolveSaleSyncScope(w);
    const rent = resolveRentSyncScope(w);
    assert.equal(sale.ok, true);
    assert.equal(rent.ok, true);
    if (sale.ok && rent.ok) {
      assert.ok((sale.lawdCds?.length ?? 0) <= 9, `${w} shard exceeds 9`);
      assert.deepEqual(sale.lawdCds, rent.lawdCds);
    }
  }
});

test('5. 데이터 완전성 평가기: 이름만으로 READY 판정 금지 — 미적재 구는 NOT_SEEDED', () => {
  const bundangEmpty = evaluateGyeonggiDistrictReadiness({
    lawdCd: '41135',
    masterCount: 0,
    coordCount: 0,
    exactCoordCount: 0,
    householdCount: 0,
    saleCount: 0,
    saleWithAptSeqCount: 0,
    saleCompleteCells: 0,
    rentCount: 0,
    rentWithAptSeqCount: 0,
    locationFeatureCount: 0,
    schoolCount: 0,
    presaleCount: 0,
  });
  assert.equal(bundangEmpty.tier, 'NOT_SEEDED');
  assert.equal(bundangEmpty.saleBetaReady, false);
  assert.equal(bundangEmpty.scoreV2Ready, false);
  assert.equal(bundangEmpty.onePageReportReady, false);
  assert.ok(bundangEmpty.missingRequirements.includes('APARTMENT_MASTER'));
  assert.ok(bundangEmpty.missingRequirements.includes('SALE_TRADES'));

  const suwonYeongtongActual = evaluateGyeonggiDistrictReadiness({
    lawdCd: '41117',
    masterCount: 148,
    coordCount: 148,
    exactCoordCount: 0,
    householdCount: 0,
    saleCount: 112723,
    saleWithAptSeqCount: 112723,
    saleCompleteCells: 16,
    rentCount: 0,
    rentWithAptSeqCount: 0,
    locationFeatureCount: 0,
    schoolCount: 0,
    presaleCount: 0,
  });
  assert.equal(suwonYeongtongActual.tier, 'PUBLIC_8_SALE_ONLY');
  assert.equal(suwonYeongtongActual.saleBetaReady, true);
  assert.equal(suwonYeongtongActual.rentReady, false);
  assert.equal(suwonYeongtongActual.scoreV2Ready, false);
  assert.equal(suwonYeongtongActual.onePageReportReady, false);
});
