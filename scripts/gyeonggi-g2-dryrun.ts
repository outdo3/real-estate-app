/**
 * GYEONGGI_EXPANSION_G2_DRYRUN_V1 — 경기도 Wave 1 실데이터 수집·적재 드라이런 & 실행 계획 검증기.
 *
 * 기본 모드: 100% DRY-RUN (DB 쓰기 0, MOLIT/Kakao 대량 호출 0, 공개 노출 변경 0).
 * 실제 운영 적재(--apply)는 명시적 사용자 승인 후 ALLOW_PROD_DB_WRITE=1 & G2_WAVE1_APPLY_APPROVED=1
 * 환경변수가 모두 설정될 때까지 하드 차단된다.
 *
 * 실행 예:
 *   npx tsx scripts/gyeonggi-g2-dryrun.ts
 */

import {
  buildGyeonggiG2Wave1Plan,
  GYEONGGI_WAVE1_DISTRICTS,
  validateSurgicalRollbackManifest,
} from '../src/lib/sync/gyeonggi-g2-plan';
import { resolveSaleSyncScope } from '../src/lib/sync/sale-sync-scope';
import { resolveRentSyncScope } from '../src/lib/sync/rent-sync-scope';
import { GYEONGGI_EXPANSION_LAWDCDS } from '../src/lib/region/enablement';

export interface DryRunReport {
  mode: 'DRY_RUN';
  dbWritesExecuted: 0;
  molitCallsExecuted: 0;
  kakaoCallsExecuted: 0;
  applyBlockedReason: string | null;
  publicExposureCheck: {
    expansionLawdCdsCount: number;
    isDisabledByDefault: boolean;
  };
  scopeAlignment: {
    saleWave1Ok: boolean;
    rentWave1Ok: boolean;
    districtCount: number;
  };
  plan: ReturnType<typeof buildGyeonggiG2Wave1Plan>;
  rollbackSelfTestOk: boolean;
}

export function runGyeonggiG2DryRun(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env
): DryRunReport {
  const wantsApply = argv.includes('--apply');
  if (wantsApply && (env.ALLOW_PROD_DB_WRITE !== '1' || env.G2_WAVE1_APPLY_APPROVED !== '1')) {
    throw new Error(
      'BLOCKED_FOR_APPLY: 운영 DB 쓰기는 사용자 승인(G2_WAVE1_APPLY_APPROVED=1) 및 ALLOW_PROD_DB_WRITE=1 없이는 실행할 수 없습니다.'
    );
  }

  const saleScope = resolveSaleSyncScope('gyeonggi-wave1');
  const rentScope = resolveRentSyncScope('gyeonggi-wave1');
  const plan = buildGyeonggiG2Wave1Plan({
    asOfYm: '202612',
    saleFromYm: '200601',
    rentMonths: 24,
    includeExisting8RentSupplement: true,
  });

  const rollbackSelfTest = validateSurgicalRollbackManifest({
    runId: 'g2-wave1-dryrun-check-001',
    lawdCd: GYEONGGI_WAVE1_DISTRICTS[0],
    insertedNaturalKeys: ['dryrun-sample-key-1'],
  });

  return {
    mode: 'DRY_RUN',
    dbWritesExecuted: 0,
    molitCallsExecuted: 0,
    kakaoCallsExecuted: 0,
    applyBlockedReason: wantsApply ? null : 'DRY_RUN_DEFAULT_SAFE_MODE',
    publicExposureCheck: {
      expansionLawdCdsCount: GYEONGGI_EXPANSION_LAWDCDS.length,
      isDisabledByDefault: GYEONGGI_EXPANSION_LAWDCDS.length === 0,
    },
    scopeAlignment: {
      saleWave1Ok:
        saleScope.ok &&
        saleScope.lawdCds?.length === GYEONGGI_WAVE1_DISTRICTS.length &&
        GYEONGGI_WAVE1_DISTRICTS.every((c) => saleScope.lawdCds!.includes(c)),
      rentWave1Ok:
        rentScope.ok &&
        rentScope.lawdCds?.length === GYEONGGI_WAVE1_DISTRICTS.length &&
        GYEONGGI_WAVE1_DISTRICTS.every((c) => rentScope.lawdCds!.includes(c)),
      districtCount: GYEONGGI_WAVE1_DISTRICTS.length,
    },
    plan,
    rollbackSelfTestOk: rollbackSelfTest.ok,
  };
}

const isDirectExecution =
  typeof require !== 'undefined' && require.main === module;

if (isDirectExecution) {
  const report = runGyeonggiG2DryRun();
  console.log(JSON.stringify(report, null, 2));
}
