import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildG3GeocodingPlan,
  filterRenderableMapMarkers,
  isSafeRenderableMasterCoord,
  planRentMasterEnrichment,
} from './gyeonggi-g3-enrichment';
import { resolveGyeonggiExpansionDbOnly } from '../region/enablement';

test('G3-A: 미확인/null/failed 좌표는 지도 마커 렌더링에서 제외된다', () => {
  assert.equal(isSafeRenderableMasterCoord(null, null, null), false);
  assert.equal(isSafeRenderableMasterCoord(37.38, null, 'exact'), false);
  assert.equal(isSafeRenderableMasterCoord(0, 127.1, 'exact'), false);
  assert.equal(isSafeRenderableMasterCoord(37.38, 127.1, 'failed'), false);
  assert.equal(isSafeRenderableMasterCoord(37.38, 127.1, 'unverified'), false);
  assert.equal(isSafeRenderableMasterCoord(37.38, 127.1, 'exact'), true);

  const filtered = filterRenderableMapMarkers([
    { aptSeq: '41135-1', latitude: null, longitude: null, geocodeQuality: null },
    { aptSeq: '41135-2', latitude: 37.382, longitude: 127.119, geocodeQuality: 'exact' },
  ]);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].aptSeq, '41135-2');
});

test('G3-A: 지오코딩 계획은 주소 보유 단지만 Kakao 호출 대상으로 산출한다', () => {
  const plan = buildG3GeocodingPlan([
    {
      id: 1,
      aptSeq: '41135-100',
      name: '시범한양',
      sggCd: '41135',
      umdName: '서현동',
      jibun: '87',
      latitude: null,
      longitude: null,
      geocodeQuality: null,
    },
    {
      id: 2,
      aptSeq: '41135-101',
      name: '캐시단지',
      sggCd: '41135',
      umdName: '정자동',
      jibun: '12',
      latitude: null,
      longitude: null,
      geocodeQuality: null,
    },
  ], new Map([['41135-101', { latitude: 37.36, longitude: 127.11, quality: 'exact' }]]));

  assert.equal(plan.totalMasters, 2);
  assert.equal(plan.freeCacheMatchedCount, 1);
  assert.equal(plan.kakaoGeocodingRequiredCount, 1);
  assert.equal(plan.estimatedKakaoApiCalls, 2);
  assert.equal(plan.queries[0].addressQuery, '경기도 분당구 서현동 87');
});

test('G3-B: 전월세 미연결 보완은 공식 aptSeq만 허용하고 이름만 있는 행은 거부한다', () => {
  const result = planRentMasterEnrichment(
    [
      {
        lawdCd: '41463',
        aptSeq: '41463-1816',
        aptName: '수지구청역롯데캐슬하이브엘',
        dong: '보정동',
        jibun: '1404',
        buildYear: 2024,
        rentCount: 864,
      },
      {
        lawdCd: '41135',
        aptSeq: null,
        aptName: '이름만있는단지',
        dong: '서현동',
        jibun: '10',
        buildYear: 2000,
        rentCount: 15,
      },
    ],
    new Set(['41135-1']),
    new Set()
  );

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].aptSeq, '41463-1816');
  assert.equal(result.candidates[0].cause, 'RENT_ONLY_MISSING_MASTER');
  assert.equal(result.candidates[0].latitude, null);
  assert.equal(result.unmatchableCount, 1);
  assert.equal(result.deterministicLinkableRows, 864);
  assert.equal(result.unmatchableRows, 15);
});

test('G3-C: 경기 확장 allowlist는 설정 시에만 DB-only로 동작한다', () => {
  assert.equal(resolveGyeonggiExpansionDbOnly([], '41135'), false);
  assert.equal(resolveGyeonggiExpansionDbOnly(['41135'], '41135'), true);
});
