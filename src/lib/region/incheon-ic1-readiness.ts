/**
 * INCHEON_IC1_READINESS_V1 — 인천광역시 2군 9구(2026-07-01 행정구역 개편 반영)
 * 기준 코드 레지스트리 및 개편 전후 거래 연결 규칙.
 *
 * 원칙:
 * 1. 이 모듈은 정적 config이며, 서비스 공개 스위치(enablement.ts)를 열지 않는다.
 * 2. 2026-07-01 개편으로 폐지·분할된 구코드(28110, 28140, 28260)는 **MOLIT 조회에 쓰지 않는다**.
 *    MOLIT는 과거 이력(2006~)까지 신설구 코드로 재코딩했고, 구코드는 정상 응답 0건을 돌려준다
 *    (2026-12-12 실측, docs/development/INCHEON_IC3_READINESS_V1.md). 구코드를 조회해 EMPTY_VALID로
 *    기록하면 "거래 없음"을 지어내게 된다. 구코드는 aptSeq 접두사(예: '28260-123') 해석에만 남는다.
 * 3. 단지명 단독 재매칭은 금지하며, 법정동이 모호하면 null을 반환한다.
 */

export const INCHEON_SIDO = {
  code: '28',
  name: '인천광역시',
  shortName: '인천',
} as const;

/** 2026년 7월 1일 인천광역시 행정체제 개편(2군 8구 → 2군 9구) 시행 월. */
export const INCHEON_REORG_EFFECTIVE_YM = '202607';

/**
 * 개편 영향 없이 코드가 유지되는 인천 7개 구·군 (Wave 1 우선 수집 대상).
 * - 28177 미추홀구, 28185 연수구, 28200 남동구, 28237 부평구, 28245 계양구, 28710 강화군, 28720 옹진군
 */
export const INCHEON_WAVE1_STABLE_DISTRICTS = [
  '28177',
  '28185',
  '28200',
  '28237',
  '28245',
  '28710',
  '28720',
] as const;

/**
 * 2026-07-01 개편으로 신설된 인천 4개 자치구 (Wave 2 수집 대상).
 * - 28125 제물포구 (구 중구 내륙 + 구 동구 통합)
 * - 28155 영종구 (구 중구 영종·용유도 분리)
 * - 28275 서해구 (구 서구 아라뱃길 이남 분구)
 * - 28290 검단구 (구 서구 아라뱃길 이북 분구)
 */
export const INCHEON_WAVE2_REORG_NEW_DISTRICTS = [
  '28125',
  '28155',
  '28275',
  '28290',
] as const;

/** 2026-07-01 이후 현행 인천 2군 9구 전체 11개 MOLIT leaf 코드. */
export const INCHEON_ALL_11_DISTRICTS = [
  '28125',
  '28155',
  '28177',
  '28185',
  '28200',
  '28237',
  '28245',
  '28275',
  '28290',
  '28710',
  '28720',
] as const;

/** 2026-07-01 개편으로 폐지·전환된 종전 3개 자치구 코드. aptSeq 접두사에는 남지만 MOLIT 조회 대상이 아니다. */
export const INCHEON_LEGACY_PRE_202607_CODES = [
  '28110', // 종전 중구 -> 제물포구(28125) / 영종구(28155)
  '28140', // 종전 동구 -> 제물포구(28125)
  '28260', // 종전 서구 -> 서해구(28275) / 검단구(28290)
] as const;

export const INCHEON_DISTRICT_NAMES: Readonly<Record<string, string>> = {
  '28125': '제물포구',
  '28155': '영종구',
  '28177': '미추홀구',
  '28185': '연수구',
  '28200': '남동구',
  '28237': '부평구',
  '28245': '계양구',
  '28275': '서해구',
  '28290': '검단구',
  '28710': '강화군',
  '28720': '옹진군',
  '28110': '중구(개편전)',
  '28140': '동구(개편전)',
  '28260': '서구(개편전)',
};

/** IC1 단계에서는 Production 공개 노출을 0으로 유지한다. */
export const INCHEON_EXPANSION_LAWDCDS = [] as const;

const YEONGJONG_DONGS = new Set([
  '운서동',
  '운남동',
  '운북동',
  '중산동',
  '을왕동',
  '남북동',
  '덕교동',
  '무의동',
]);

const JEMULPO_FROM_JUNGGU_DONGS = new Set([
  '중앙동1가', '중앙동2가', '중앙동3가', '중앙동4가',
  '해안동1가', '해안동2가', '해안동3가', '해안동4가',
  '관동1가', '관동2가', '관동3가',
  '항동1가', '항동2가', '항동3가', '항동4가', '항동5가', '항동6가', '항동7가',
  '송학동1가', '송학동2가', '송학동3가',
  '사동', '신생동', '신포동', '답동', '신흥동1가', '신흥동2가', '신흥동3가',
  '선화동', '유동', '율목동', '도원동', '내동', '경동', '용동', '인현동',
  '전동', '북성동1가', '북성동2가', '북성동3가', '선린동', '송월동1가', '송월동2가', '송월동3가',
  '연안동',
]);

const GEOMDAN_DONGS = new Set([
  '원당동',
  '당하동',
  '마전동',
  '불로동',
  '오류동',
  '왕길동',
  '금곡동',
  '대곡동',
  '아라동',
  '검단동',
  '백석동',
]);

/** 동구(28140)와 서구(28260) 모두에 존재하는 중복 법정동명 (반드시 lawdCd와 함께 판정). */
export const INCHEON_DUPLICATE_DONG_NAMES = ['금곡동'] as const;

const SEOHAE_DONGS = new Set([
  '검암동',
  '청라동',
  '가정동',
  '신현동',
  '석남동',
  '가좌동',
  '연희동',
  '심곡동',
  '공촌동',
  '시천동',
  '경서동',
  '원창동',
]);

/** aptSeq('28110-123')에서 5자리 시군구 접두사를 추출한다. */
export function extractIncheonAptSeqPrefix(aptSeq: string | null | undefined): string | null {
  if (!aptSeq) return null;
  const m = /^(\d{5})-/.exec(aptSeq.trim());
  return m ? m[1] : null;
}

/**
 * 개편 전후 시군구 코드 + 법정동명으로 2026-07 이후 현행 자치구 코드를 해석한다.
 * - 단일 승계(28140 -> 28125)는 즉시 매핑한다.
 * - 분할 구(28110, 28260)는 명시된 법정동 집합에 일치할 때만 매핑하며, 모호하면 null을 반환한다.
 */
export function resolveIncheonCanonicalDistrict(input: {
  lawdCd: string;
  dong?: string | null;
}): string | null {
  const { lawdCd } = input;
  const dong = (input.dong ?? '').trim();

  if ((INCHEON_ALL_11_DISTRICTS as readonly string[]).includes(lawdCd)) {
    return lawdCd;
  }
  if (lawdCd === '28140') {
    return '28125';
  }
  if (lawdCd === '28110') {
    if (!dong) return null;
    if (YEONGJONG_DONGS.has(dong)) return '28155';
    if (JEMULPO_FROM_JUNGGU_DONGS.has(dong)) return '28125';
    return null;
  }
  if (lawdCd === '28260') {
    if (!dong) return null;
    if (GEOMDAN_DONGS.has(dong)) return '28290';
    if (SEOHAE_DONGS.has(dong)) return '28275';
    return null;
  }
  return null;
}
