/**
 * INCHEON_WAVE1_SCHEDULE_V1 — 인천 Wave 1(7개 구·군) 남은 셀 계산과 일별·배치 계획. 순수 함수(DB·네트워크 없음).
 *
 * 일일 호출 상한은 임의의 큰 값이 아니라 **그날 제공자 잔여량**에서 산출한다:
 *   usable = 제공자 잔여 − Cron 보호 예산(2,000) − 안전 여유(500) − (아직 남은 오늘 Cron 예상 호출)
 *   dailyCap = floor(usable × 0.5), 상한 hardMax
 * 0.5를 곱하는 이유: 2026-12-12에 제공자가 일시적으로 낮은 잔여를 보고한 적이 있고(G8.6), 출처 불명 소비자가
 * 같은 키를 쓸 수 있어 남은 여유의 절반만 쓴다. 오늘 Cron이 모두 끝난 뒤(10:30 KST 이후)에는 forecast를 0으로 둔다.
 */

import { generateYmRange } from './gyeonggi-g2-plan';
import { INCHEON_WAVE1_STABLE_DISTRICTS } from '../region/incheon-ic1-readiness';

export type Wave1Dataset = 'SALE' | 'RENT';

export interface Wave1Cell {
  lawdCd: string;
  dealYmd: string;
}

export interface Wave1Remaining {
  sale: Wave1Cell[];
  rent: Wave1Cell[];
}

/** 아직 검증 완료(COMPLETE/EMPTY_VALID)로 기록되지 않은 셀만 남긴다. completedKeys = `${lawdCd}:${dealYmd}`. */
export function computeWave1Remaining(input: {
  asOfYm: string;
  saleFromYm?: string;
  rentFromYm?: string;
  completed: { sale: ReadonlySet<string>; rent: ReadonlySet<string> };
}): Wave1Remaining {
  const saleMonths = generateYmRange(input.saleFromYm ?? '200601', input.asOfYm);
  const rentMonths = generateYmRange(input.rentFromYm ?? '202501', input.asOfYm);
  const pick = (months: string[], done: ReadonlySet<string>) => {
    const out: Wave1Cell[] = [];
    for (const dealYmd of [...months].reverse()) {
      for (const lawdCd of INCHEON_WAVE1_STABLE_DISTRICTS) {
        if (!done.has(`${lawdCd}:${dealYmd}`)) out.push({ lawdCd, dealYmd });
      }
    }
    return out; // 최신 월부터, 같은 월은 구 코드 순
  };
  return { sale: pick(saleMonths, input.completed.sale), rent: pick(rentMonths, input.completed.rent) };
}

export const WAVE1_CALLS_PER_CELL: Readonly<Record<Wave1Dataset, number>> = { SALE: 1.05, RENT: 1.15 };

export function estimateCalls(dataset: Wave1Dataset, cells: number): number {
  return Math.ceil(cells * WAVE1_CALLS_PER_CELL[dataset]);
}

export interface DailyBudgetInput {
  providerRemaining: number;
  cronReserve?: number;
  safetyMargin?: number;
  /** 오늘 아직 안 돈 Cron이 쓸 것으로 예상하는 호출 수. 오늘 Cron이 끝났으면 0. */
  remainingCronForecast?: number;
  factor?: number;
  hardMax?: number;
}

export function computeDailyBackfillBudget(input: DailyBudgetInput): { usable: number; dailyCap: number; reasons: string[] } {
  const reserve = input.cronReserve ?? 2_000;
  const margin = input.safetyMargin ?? 500;
  const forecast = input.remainingCronForecast ?? 0;
  const usable = Math.max(0, Math.floor(input.providerRemaining) - reserve - margin - forecast);
  const dailyCap = Math.min(Math.floor(usable * (input.factor ?? 0.5)), input.hardMax ?? 3_000);
  const reasons: string[] = [];
  if (usable === 0) reasons.push('NO_USABLE_BUDGET');
  return { usable, dailyCap, reasons };
}

export interface Wave1Batch {
  id: string;
  dataset: Wave1Dataset;
  label: string;
  cells: number;
  estCalls: number;
  lawdCds: string[];
  fromYm: string;
  toYm: string;
}

export interface Wave1Day {
  day: number;
  dataset: Wave1Dataset;
  batches: Wave1Batch[];
  estCalls: number;
}

/**
 * 남은 셀을 배치로 자른다. 한 배치는 estCalls ≤ batchCap, 같은 월 묶음은 쪼개지 않는다(월 단위 완결).
 * 일은 매매·전월세를 섞지 않고(오퍼레이션 쿼터가 별개) 일일 상한 안에서 배치를 채운다.
 * 순서: 최근 24개월 매매 → 전월세 24개월 → 과거 매매(최신 연도부터).
 */
export function buildWave1Schedule(input: {
  remaining: Wave1Remaining;
  dailyCapSale: number;
  dailyCapRent: number;
  batchCap?: number;
  recentSaleMonths?: number;
}): { days: Wave1Day[]; totals: { saleCells: number; rentCells: number; saleCalls: number; rentCalls: number; batches: number } } {
  const batchCap = input.batchCap ?? 450;
  const recentN = input.recentSaleMonths ?? 24;
  const group = (cells: Wave1Cell[]) => {
    const byMonth = new Map<string, Wave1Cell[]>();
    for (const c of cells) (byMonth.get(c.dealYmd) ?? byMonth.set(c.dealYmd, []).get(c.dealYmd)!).push(c);
    return [...byMonth.entries()].sort(([a], [b]) => b.localeCompare(a)); // 최신 월부터
  };
  const chunk = (dataset: Wave1Dataset, label: string, cells: Wave1Cell[]): Wave1Batch[] => {
    const out: Wave1Batch[] = [];
    let cur: Wave1Cell[] = [];
    const flush = () => {
      if (!cur.length) return;
      const months = [...new Set(cur.map((c) => c.dealYmd))].sort();
      out.push({
        id: '', dataset, label, cells: cur.length, estCalls: estimateCalls(dataset, cur.length),
        lawdCds: [...new Set(cur.map((c) => c.lawdCd))].sort(), fromYm: months[0], toYm: months[months.length - 1],
      });
      cur = [];
    };
    for (const [, monthCells] of group(cells)) {
      if (cur.length && estimateCalls(dataset, cur.length + monthCells.length) > batchCap) flush();
      cur.push(...monthCells);
    }
    flush();
    return out;
  };

  const saleSorted = [...input.remaining.sale];
  const months = [...new Set(saleSorted.map((c) => c.dealYmd))].sort((a, b) => b.localeCompare(a));
  const recentSet = new Set(months.slice(0, recentN));
  const recentSale = chunk('SALE', '최근 매매', saleSorted.filter((c) => recentSet.has(c.dealYmd)));
  const pastSale = chunk('SALE', '과거 매매', saleSorted.filter((c) => !recentSet.has(c.dealYmd)));
  const rent = chunk('RENT', '전월세', input.remaining.rent);

  const days: Wave1Day[] = [];
  const place = (batches: Wave1Batch[], cap: number, dataset: Wave1Dataset) => {
    for (const b of batches) {
      let day = days.filter((d) => d.dataset === dataset).at(-1);
      if (!day || day.estCalls + b.estCalls > cap) {
        day = { day: 0, dataset, batches: [], estCalls: 0 };
        days.push(day);
      }
      day.batches.push(b);
      day.estCalls += b.estCalls;
    }
  };
  place(recentSale, input.dailyCapSale, 'SALE');
  place(rent, input.dailyCapRent, 'RENT');
  place(pastSale, input.dailyCapSale, 'SALE');
  // 매매·전월세는 같은 날 병행 가능(오퍼레이션 쿼터가 분리) — 날짜는 종류별로 센다.
  const counters: Record<Wave1Dataset, number> = { SALE: 0, RENT: 0 };
  let n = 0;
  for (const d of days) {
    d.day = ++counters[d.dataset];
    for (const b of d.batches) b.id = `W1-${d.dataset[0]}${d.day}-${String(++n).padStart(2, '0')}`;
  }
  return {
    days,
    totals: {
      saleCells: input.remaining.sale.length, rentCells: input.remaining.rent.length,
      saleCalls: estimateCalls('SALE', input.remaining.sale.length), rentCalls: estimateCalls('RENT', input.remaining.rent.length),
      batches: days.reduce((a, d) => a + d.batches.length, 0),
    },
  };
}
