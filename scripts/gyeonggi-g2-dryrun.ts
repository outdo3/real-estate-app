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
  buildGyeonggiG5Wave2Plan,
  buildGyeonggiG6Wave3Plan,
  buildGyeonggiG7Wave4Plan,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  GYEONGGI_WAVE3_DISTRICTS,
  GYEONGGI_WAVE4_DISTRICTS,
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
  const waveArg = argv.find((a) => a.startsWith('--wave='))?.split('=')[1];
  const wave =
    waveArg === 'wave4'
      ? 'wave4'
      : waveArg === 'wave3'
        ? 'wave3'
        : waveArg === 'wave2-bh'
          ? 'wave2-bh'
          : waveArg === 'wave2'
            ? 'wave2'
            : 'wave1';
  const targetDistricts =
    wave === 'wave4'
      ? GYEONGGI_WAVE4_DISTRICTS
      : wave === 'wave3'
        ? GYEONGGI_WAVE3_DISTRICTS
        : wave === 'wave2-bh'
          ? GYEONGGI_WAVE2_BH_DISTRICTS
          : wave === 'wave2'
            ? GYEONGGI_WAVE2_DISTRICTS
            : GYEONGGI_WAVE1_DISTRICTS;
  const scopeName =
    wave === 'wave4'
      ? 'gyeonggi-wave4'
      : wave === 'wave3'
        ? 'gyeonggi-wave3'
        : wave === 'wave2-bh'
          ? 'gyeonggi-wave2-bh'
          : wave === 'wave2'
            ? 'gyeonggi-wave2'
            : 'gyeonggi-wave1';

  const wantsApply = argv.includes('--apply');
  const approvedFlag =
    wave === 'wave4'
      ? env.G7_WAVE4_APPLY_APPROVED === '1'
      : wave === 'wave3'
        ? env.G6_WAVE3_APPLY_APPROVED === '1'
        : wave === 'wave2'
          ? env.G5_WAVE2_APPLY_APPROVED === '1'
          : env.G2_WAVE1_APPLY_APPROVED === '1';
  if (wantsApply && (env.ALLOW_PROD_DB_WRITE !== '1' || !approvedFlag)) {
    const flagName =
      wave === 'wave4'
        ? 'G7_WAVE4_APPLY_APPROVED=1'
        : wave === 'wave3'
          ? 'G6_WAVE3_APPLY_APPROVED=1'
          : wave === 'wave2'
            ? 'G5_WAVE2_APPLY_APPROVED=1'
            : 'G2_WAVE1_APPLY_APPROVED=1';
    throw new Error(
      `BLOCKED_FOR_APPLY: 운영 DB 쓰기는 사용자 승인(${flagName}) 및 ALLOW_PROD_DB_WRITE=1 없이는 실행할 수 없습니다.`
    );
  }

  const saleScope = resolveSaleSyncScope(scopeName);
  const rentScope = resolveRentSyncScope(scopeName);
  const plan =
    wave === 'wave4'
      ? buildGyeonggiG7Wave4Plan({ asOfYm: '202612', saleFromYm: '200601', rentMonths: 24 })
      : wave === 'wave3'
        ? buildGyeonggiG6Wave3Plan({ asOfYm: '202612', saleFromYm: '200601', rentMonths: 24 })
      : wave === 'wave2' || wave === 'wave2-bh'
        ? (() => {
            const p = buildGyeonggiG5Wave2Plan({ asOfYm: '202612', saleFromYm: '200601', rentMonths: 24 });
            if (wave === 'wave2-bh') {
              for (const s of p.stages) s.lawdCds = [...GYEONGGI_WAVE2_BH_DISTRICTS];
            }
            return p;
          })()
        : buildGyeonggiG2Wave1Plan({
            asOfYm: '202612',
            saleFromYm: '200601',
            rentMonths: 24,
            includeExisting8RentSupplement: true,
          });

  const rollbackSelfTest = validateSurgicalRollbackManifest({
    runId: `g2-${wave}-dryrun-check-001`,
    lawdCd: targetDistricts[0],
    insertedNaturalKeys: ['dryrun-sample-key-1'],
  });

  const targetSet = new Set<string>(targetDistricts);
  const exposedTargetCount = GYEONGGI_EXPANSION_LAWDCDS.filter((c) => targetSet.has(c)).length;

  return {
    mode: 'DRY_RUN',
    dbWritesExecuted: 0,
    molitCallsExecuted: 0,
    kakaoCallsExecuted: 0,
    applyBlockedReason: wantsApply ? null : 'DRY_RUN_DEFAULT_SAFE_MODE',
    publicExposureCheck: {
      expansionLawdCdsCount: exposedTargetCount,
      isDisabledByDefault: exposedTargetCount === 0,
    },
    scopeAlignment: {
      saleWave1Ok:
        saleScope.ok &&
        saleScope.lawdCds?.length === targetDistricts.length &&
        targetDistricts.every((c) => saleScope.lawdCds!.includes(c)),
      rentWave1Ok:
        rentScope.ok &&
        rentScope.lawdCds?.length === targetDistricts.length &&
        targetDistricts.every((c) => rentScope.lawdCds!.includes(c)),
      districtCount: targetDistricts.length,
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
