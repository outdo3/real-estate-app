/**
 * INCHEON_EXPANSION_IC1_DRYRUN_V1 — 인천 IC1 실데이터 수집 계획 드라이런 검증기.
 *
 * 기본 모드: 100% DRY-RUN (DB 쓰기 0, MOLIT/Kakao API 호출 0, 공개 노출 변경 0).
 * --live-sample: MOLIT 약 22회 + DB 읽기만(쓰기 0).
 *
 * 실행 예:
 *   npx tsx scripts/incheon-ic1-dryrun.ts
 *   npx tsx scripts/incheon-ic1-dryrun.ts --wave=wave1
 *   npx tsx scripts/incheon-ic1-dryrun.ts --wave=wave2
 */

import {
  buildIncheonIc1AllPlan,
  buildIncheonIc1Wave1Plan,
  buildIncheonIc1Wave2Plan,
  expandIncheonStageCells,
  validateIncheonRollbackManifest,
  type IncheonIc1WavePlan,
} from '../src/lib/sync/incheon-ic1-plan';
import { INCHEON_ALL_11_DISTRICTS, INCHEON_EXPANSION_LAWDCDS } from '../src/lib/region/incheon-ic1-readiness';

export interface IncheonDryRunReport {
  mode: 'DRY_RUN';
  dbWritesExecuted: 0;
  molitCallsExecuted: 0;
  kakaoCallsExecuted: 0;
  checkpointDir: string;
  publicExposureCheck: {
    expansionLawdCdsCount: number;
    isDisabledByDefault: boolean;
  };
  plan: IncheonIc1WavePlan;
  expandedCellCounts: {
    saleCells: number;
    rentCells: number;
    totalCells: number;
  };
  rollbackSelfTestOk: boolean;
}

export function runIncheonIc1DryRun(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env
): IncheonDryRunReport {
  const waveArg = argv.find((a) => a.startsWith('--wave='))?.split('=')[1];
  const wave = waveArg === 'wave1' ? 'wave1' : waveArg === 'wave2' ? 'wave2' : 'all';

  if (argv.includes('--apply')) {
    const approved =
      env.ALLOW_PROD_DB_WRITE === '1' &&
      (wave === 'wave1'
        ? env.IC1_WAVE1_APPLY_APPROVED === '1'
        : wave === 'wave2'
          ? env.IC1_WAVE2_APPLY_APPROVED === '1'
          : env.IC1_WAVE1_APPLY_APPROVED === '1' && env.IC1_WAVE2_APPLY_APPROVED === '1');
    if (!approved) {
      throw new Error(
        'BLOCKED_FOR_APPLY: 인천 IC1 운영 DB 쓰기는 명시적 승인 플래그(ALLOW_PROD_DB_WRITE=1 & IC1_WAVE*_APPLY_APPROVED=1) 없이 실행할 수 없습니다.'
      );
    }
  }

  const plan =
    wave === 'wave1'
      ? buildIncheonIc1Wave1Plan()
      : wave === 'wave2'
        ? buildIncheonIc1Wave2Plan()
        : buildIncheonIc1AllPlan();

  const saleCells = expandIncheonStageCells(plan.stages[0]).length;
  const rentCells = expandIncheonStageCells(plan.stages[1]).length;
  const rollbackSelfTest = validateIncheonRollbackManifest({
    runId: `ic1-${wave}-dryrun-check-001`,
    lawdCd: plan.targetDistricts[0].lawdCd,
    insertedNaturalKeys: ['dryrun-sample-key-1'],
  });

  return {
    mode: 'DRY_RUN',
    dbWritesExecuted: 0,
    molitCallsExecuted: 0,
    kakaoCallsExecuted: 0,
    checkpointDir: 'tmp/incheon-ic1-apply',
    publicExposureCheck: {
      expansionLawdCdsCount: INCHEON_EXPANSION_LAWDCDS.length,
      isDisabledByDefault: INCHEON_EXPANSION_LAWDCDS.length === 0,
    },
    plan,
    expandedCellCounts: {
      saleCells,
      rentCells,
      totalCells: saleCells + rentCells,
    },
    rollbackSelfTestOk: rollbackSelfTest.ok,
  };
}

/**
 * --live-sample: 현행 11개 코드의 직전 완료 월을 실제로 조회해 적재 판정까지 돌린다.
 * MOLIT 호출 약 22회, DB는 읽기만(dry-run 모드는 행·커버리지를 쓰지 않는다). 중앙 원장에는 기록되지 않는다.
 */
async function runLiveSample(): Promise<void> {
  const path = await import('path');
  const dotenv = await import('dotenv');
  dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
  dotenv.config({ path: path.resolve(__dirname, '../.env.local'), override: true, quiet: true });

  const { syncOneSaleCell } = await import('../src/lib/sync/sale-sync-core');
  const { syncOneRentCell } = await import('../src/lib/sync/rent-sync-core');
  const { MolitCentralQuotaBridge, setProcessMolitQuotaBridge } = await import('../src/lib/sync/molit-central-quota-bridge');
  const { prisma } = await import('../src/lib/prisma');
  const { latestCompleteMonth } = await import('./rent-trade-history/incremental-sync-completed-month-logic');

  const bridge = new MolitCentralQuotaBridge(null, () => 'LEGACY', { maxRequests: 40 });
  setProcessMolitQuotaBridge(bridge);
  const dealYmd = latestCompleteMonth(new Date());
  const silent = () => {};
  try {
    for (const lawdCd of INCHEON_ALL_11_DISTRICTS) {
      const sale = await syncOneSaleCell(lawdCd, dealYmd, 'dry-run', silent);
      const rent = await syncOneRentCell(lawdCd, dealYmd, 'dry-run', [], silent);
      for (const [kind, r] of [['SALE', sale], ['RENT', rent]] as const) {
        console.log(`${kind} ${lawdCd} ${dealYmd} ${r.status} source=${r.sourceTotalCount} fetched=${r.fetched} wouldInsert=${r.inserted} blocked=${r.blocked} review=${r.reviewCandidates}`);
      }
    }
    console.log(`httpRequests=${bridge.requestCount} dbWrites=0`);
  } finally {
    setProcessMolitQuotaBridge(null);
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  if (process.argv.includes('--live-sample')) {
    runLiveSample().catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  } else {
    console.log(JSON.stringify(runIncheonIc1DryRun(), null, 2));
  }
}
