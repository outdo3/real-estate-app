import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SeedCandidate } from '../seoul-master-seed-plan-logic';
import {
  aptSeqPrefixCompatible,
  classifyIncheonCandidates,
  classifyIncheonForward,
  computeMasterLinkRate,
  incheonAddressQuery,
  incheonGateLawdCdsForAptSeqPrefix,
  incheonPlanHash,
  incheonSigungu,
  incheonToCreateData,
  tierAWindowStart,
  verifyIncheonReverse,
} from './incheon-master-seed-logic';

function cand(over: Partial<SeedCandidate> & { aptSeq: string; lawdCd: string }): SeedCandidate {
  return {
    name: '테스트단지', normalizedName: '테스트단지', umdNm: '학익동', umdCd: '10200', jibun: '123-4', buildYear: 2005,
    roadAddress: null, tradeCount: 2, latestDealDate: '2026-11-15', names: ['테스트단지'], umdCds: ['10200'],
    jibuns: ['123-4'], buildYears: [2005], roadAddresses: [], sggCds: [over.lawdCd], sources: ['SALE'], ...over,
  } as SeedCandidate;
}
const WINDOW = tierAWindowStart('202612');
const run = (cands: SeedCandidate[], existing: string[] = []) => {
  const by = new Map<string, SeedCandidate[]>();
  for (const c of cands) (by.get(c.aptSeq) ?? by.set(c.aptSeq, []).get(c.aptSeq)!).push(c);
  return classifyIncheonCandidates({ entriesByAptSeq: by, existingAptSeqs: new Set(existing), windowStart: WINDOW });
};

test('인천 마스터: 미추홀구 파일럿형 단지는 READY이고 sggCd는 조회된 구, aptSeq는 그대로다', () => {
  const [r] = run([cand({ aptSeq: '28177-110', lawdCd: '28177' })]);
  assert.equal(r.status, 'READY');
  const data = incheonToCreateData(r, { status: 'VERIFIED', lat: 37.44, lng: 126.65 });
  assert.equal(data.aptSeq, '28177-110');
  assert.equal(data.sggCd, '28177');
  assert.equal(data.sido, '인천');
  assert.equal(data.sigungu, '미추홀구');
  assert.equal(data.geocodeQuality, 'exact');
});

test('인천 마스터: 개편 전 구코드 aptSeq는 승계 구 셀에서만 정상이다(접두사를 고치지 않는다)', () => {
  assert.equal(aptSeqPrefixCompatible('28260', '28275'), true);
  assert.equal(aptSeqPrefixCompatible('28260', '28290'), true);
  assert.equal(aptSeqPrefixCompatible('28140', '28125'), true);
  assert.equal(aptSeqPrefixCompatible('28140', '28155'), false);
  assert.equal(aptSeqPrefixCompatible('28110', '28177'), false);
  const [ok] = run([cand({ aptSeq: '28260-77', lawdCd: '28275', umdNm: '청라동' })]);
  assert.equal(ok.status, 'READY');
  assert.equal(ok.aptSeq, '28260-77');
  assert.equal(ok.district, '28275');
  const [bad] = run([cand({ aptSeq: '28260-77', lawdCd: '28125' })]);
  assert.equal(bad.status, 'REVIEW');
  assert.deepEqual(bad.reasons, ['APTSEQ_DISTRICT_MISMATCH']);
});

test('인천 마스터: 같은 aptSeq가 다른 구 셀에 나오면 추정하지 않고 REVIEW, 구코드 셀은 대상이 아니다', () => {
  const [r] = run([cand({ aptSeq: '28260-5', lawdCd: '28275' }), cand({ aptSeq: '28260-5', lawdCd: '28290' })]);
  assert.equal(r.status, 'REVIEW');
  assert.deepEqual(r.reasons, ['CROSS_DISTRICT_CONFLICT']);
  const [old] = run([cand({ aptSeq: '28260-9', lawdCd: '28260' })]);
  assert.equal(old.status, 'OUT_OF_TARGET');
});

test('인천 마스터: 이미 있는 단지·오래된 단지·필수 필드 누락·이름 변형을 구분한다', () => {
  const rows = run(
    [
      cand({ aptSeq: '28177-1', lawdCd: '28177' }),
      cand({ aptSeq: '28177-2', lawdCd: '28177', latestDealDate: '2020-01-01' }),
      cand({ aptSeq: '28177-3', lawdCd: '28177', jibun: '', jibuns: [] }),
      cand({ aptSeq: '28177-4', lawdCd: '28177', names: ['가나', '가나아파트'] }),
      cand({ aptSeq: '28177-5', lawdCd: '28177', umdCd: '12' }),
    ],
    ['28177-1']
  );
  const by = Object.fromEntries(rows.map((r) => [r.aptSeq, r]));
  assert.equal(by['28177-1'].status, 'EXISTING_SKIPPED');
  assert.equal(by['28177-2'].status, 'HISTORICAL_EXCLUDED');
  assert.equal(by['28177-3'].status, 'REVIEW');
  assert.ok(by['28177-3'].reasons.includes('MISSING_JIBUN'));
  assert.equal(by['28177-4'].status, 'READY'); // 이름 변형은 identity를 흔들지 않는다(표시만)
  assert.equal(by['28177-5'].status, 'REVIEW');
  assert.deepEqual(by['28177-5'].reasons, ['UMDCD_MALFORMED']);
});

test('인천 마스터: READY가 아니면 create 데이터를 만들 수 없고, 좌표는 VERIFIED일 때만 저장한다', () => {
  const [r] = run([cand({ aptSeq: '28177-1', lawdCd: '28177' })]);
  const noCoord = incheonToCreateData(r, { status: 'FORWARD_NO_MATCH', lat: null, lng: null });
  assert.equal(noCoord.latitude, null);
  assert.equal(noCoord.geocodeQuality, 'failed');
  const unattempted = incheonToCreateData(r, { status: 'NOT_ATTEMPTED', lat: null, lng: null });
  assert.equal(unattempted.geocodeQuality, null);
  const spoof = incheonToCreateData(r, { status: 'REVERSE_MISMATCH', lat: 37, lng: 126 });
  assert.equal(spoof.latitude, null);
  const [review] = run([cand({ aptSeq: '28177-3', lawdCd: '28177', jibun: '', jibuns: [] })]);
  assert.throws(() => incheonToCreateData(review, { status: 'VERIFIED', lat: 1, lng: 1 }), /NOT_READY/);
});

test('인천 좌표: 인천 필지 정확 일치만 EXACT, 다른 시도는 CROSS_REGION, 이웃 필지는 NO_MATCH', () => {
  const t = { sigungu: '제물포구', dong: '신포동', jibun: '12-3' };
  assert.equal(incheonAddressQuery(t), '인천 제물포구 신포동 12-3');
  const lot = (over: Record<string, string>) => ({
    address_type: 'REGION_ADDR', x: '126.6', y: '37.4',
    address: { region_1depth_name: '인천', region_2depth_name: '제물포구', region_3depth_name: '신포동', mountain_yn: 'N', main_address_no: '12', sub_address_no: '3', ...over },
  });
  assert.equal(classifyIncheonForward([lot({})], t).status, 'EXACT');
  assert.equal(classifyIncheonForward([lot({}), lot({})], t).status, 'AMBIGUOUS');
  assert.equal(classifyIncheonForward([lot({ sub_address_no: '4' })], t).status, 'FORWARD_NO_MATCH');
  assert.equal(classifyIncheonForward([lot({ region_1depth_name: '경기', region_2depth_name: '수원시' })], t).status, 'CROSS_REGION');
  assert.equal(classifyIncheonForward([], { ...t, jibun: '' }).status, 'JIBUN_UNPARSEABLE');
  assert.equal(verifyIncheonReverse({ address: lot({}).address }, t), 'VERIFIED');
  assert.equal(verifyIncheonReverse({ address: lot({ main_address_no: '13' }).address }, t), 'REVERSE_MISMATCH');
  assert.equal(verifyIncheonReverse(null, t), 'REVERSE_NO_RESULT');
});

test('인천 연결률: aptSeq 일치만 연결로 보고, 거래가 없으면 0%로 위장하지 않는다', () => {
  const trades = [{ aptSeq: '28177-1' }, { aptSeq: '28177-1' }, { aptSeq: '28177-2' }, { aptSeq: null }];
  const r = computeMasterLinkRate(trades, new Set(['28177-1']));
  assert.deepEqual([r.tradeRows, r.linked, r.unlinkedNoMaster, r.unlinkedNoAptSeq], [4, 2, 1, 1]);
  assert.equal(r.rate, 0.5);
  assert.deepEqual(r.unlinkedAptSeqs, ['28177-2']);
  assert.equal(computeMasterLinkRate([], new Set()).rate, null);
});

test('인천 게이트: aptSeq 구코드 접두사는 승계 구 목록으로 판정하고 인천 밖은 빈 배열이다', () => {
  assert.deepEqual(incheonGateLawdCdsForAptSeqPrefix('28260'), ['28275', '28290']);
  assert.deepEqual(incheonGateLawdCdsForAptSeqPrefix('28177'), ['28177']);
  assert.deepEqual(incheonGateLawdCdsForAptSeqPrefix('26350'), []);
  assert.equal(incheonSigungu('28290'), '검단구');
  assert.equal(incheonSigungu('28260'), null);
});

test('인천 plan hash: 입력 순서와 무관하고 내용이 바뀌면 달라진다', () => {
  const rows = run([cand({ aptSeq: '28177-1', lawdCd: '28177' }), cand({ aptSeq: '28177-2', lawdCd: '28177' })]);
  const mk = (r: (typeof rows)[number]) => incheonToCreateData(r, { status: 'FORWARD_NO_MATCH', lat: null, lng: null });
  const a = incheonPlanHash(rows.map(mk));
  assert.equal(a, incheonPlanHash([...rows].reverse().map(mk)));
  assert.notEqual(a, incheonPlanHash([mk(rows[0])]));
});
