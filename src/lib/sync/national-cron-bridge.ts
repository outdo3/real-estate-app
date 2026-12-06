/**
 * NATIONAL_CRON_BRIDGE_V1 — 기존 23개 운영 Cron과의 공용 MOLIT API 키 충돌 방지 및 단계적 전환 계획.
 *
 * 원칙:
 * 1. 신규 중앙 샤드 워커는 기본 비활성화(`NATIONAL_SYNC_WORKER_ENABLED = false`) 상태를 유지한다.
 * 2. 기존 23개 Cron 경로는 중앙 `DailyMolitQuotaLedger`를 아직 사용하지 않으므로,
 *    신규 워커는 반드시 `CRON_MOLIT_QUOTA_RESERVE(2,000)` + `providerReportedRemaining` 보수 합의를 통과해야 한다.
 * 3. KST 자정 이후라도 외부 헤더(`x-ratelimit-remaining`) 초기화가 확인되지 않으면 백필 예약을 차단한다.
 */

import { CRON_MOLIT_QUOTA_RESERVE } from './molit-quota-guard';

/** G8.1 단계에서는 신규 샤드 워커를 운영에서 기본 비활성화한다. */
export const NATIONAL_SYNC_WORKER_ENABLED = false;

export function resolveNationalWorkerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return NATIONAL_SYNC_WORKER_ENABLED && env.NATIONAL_SYNC_WORKER_OPT_IN === '1';
}

export interface LegacyCronPathSpec {
  path: string;
  scheduleUtc: string;
  dataset: 'APT_SALE' | 'APT_RENT' | 'APT_RECHECK' | 'OFFICETEL_SALE' | 'OFFICETEL_RENT' | 'OFFICETEL_RECHECK';
  usesCentralLedger: false;
  sharedApiKeyEnv: 'DATA_GO_KR_API_KEY';
}

/**
 * 중앙 쿼터 원장(`DailyMolitQuotaLedger`)을 아직 사용하지 않고 공용 `DATA_GO_KR_API_KEY`를
 * 직접 소비하는 기존 23개 Cron 실행 경로 목록.
 */
export const LEGACY_CRON_EXECUTION_PATHS: readonly LegacyCronPathSpec[] = [
  { path: '/api/cron/sale-sync?mode=apply', scheduleUtc: '0 19 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/rent-sync?mode=apply', scheduleUtc: '0 21 * * *', dataset: 'APT_RENT', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply', scheduleUtc: '0 23 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=seoul', scheduleUtc: '15 19 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=seoul', scheduleUtc: '15 23 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=gyeonggi', scheduleUtc: '30 19 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=gyeonggi', scheduleUtc: '30 23 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=seoul-b', scheduleUtc: '45 19 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=seoul-c', scheduleUtc: '0 20 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=seoul-b', scheduleUtc: '45 23 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=seoul-c', scheduleUtc: '0 0 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=gyeonggi-wave1', scheduleUtc: '15 20 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/rent-sync?mode=apply&scope=gyeonggi-wave1', scheduleUtc: '15 21 * * *', dataset: 'APT_RENT', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=gyeonggi-wave1', scheduleUtc: '15 0 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=gyeonggi-wave2', scheduleUtc: '30 20 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-sync?mode=apply&scope=gyeonggi-wave2-bh', scheduleUtc: '45 20 * * *', dataset: 'APT_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/rent-sync?mode=apply&scope=gyeonggi-wave2', scheduleUtc: '30 21 * * *', dataset: 'APT_RENT', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/rent-sync?mode=apply&scope=gyeonggi-wave2-bh', scheduleUtc: '45 21 * * *', dataset: 'APT_RENT', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=gyeonggi-wave2', scheduleUtc: '30 0 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/sale-recheck?mode=apply&scope=gyeonggi-wave2-bh', scheduleUtc: '45 0 * * *', dataset: 'APT_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/officetel-sale-sync?mode=apply', scheduleUtc: '0 1 * * *', dataset: 'OFFICETEL_SALE', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/officetel-rent-sync?mode=apply', scheduleUtc: '15 1 * * *', dataset: 'OFFICETEL_RENT', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
  { path: '/api/cron/officetel-sale-recheck?mode=apply', scheduleUtc: '30 1 * * 0', dataset: 'OFFICETEL_RECHECK', usesCentralLedger: false, sharedApiKeyEnv: 'DATA_GO_KR_API_KEY' },
] as const;

/**
 * 기존 Cron과 공용 키를 공유하는 전환 기간 동안 신규 워커가 안전하게 사용할 수 있는 보수적 잔여 예산 산출.
 */
export function resolveBridgeSafeBackfillBudget(input: {
  dailyLimit: number;
  ledgerReserved: number;
  ledgerConsumed: number;
  ledgerUncertain: number;
  providerReportedRemaining: number | null;
  providerResetConfirmed: boolean;
  cronReserve?: number;
}): { allowed: boolean; usableCalls: number; reason: string } {
  const reserve = input.cronReserve ?? CRON_MOLIT_QUOTA_RESERVE;
  if (!input.providerResetConfirmed) {
    return { allowed: false, usableCalls: 0, reason: 'PROVIDER_RESET_UNCONFIRMED' };
  }
  const internalRemaining = Math.max(
    0,
    input.dailyLimit - (input.ledgerReserved + input.ledgerConsumed + input.ledgerUncertain)
  );
  const effectiveRemaining =
    input.providerReportedRemaining != null
      ? Math.min(internalRemaining, input.providerReportedRemaining)
      : internalRemaining;

  const usableCalls = Math.max(0, effectiveRemaining - reserve);
  if (usableCalls <= 0) {
    return { allowed: false, usableCalls: 0, reason: 'QUOTA_RESERVE_PROTECTED' };
  }
  return { allowed: true, usableCalls, reason: 'OK' };
}

export const G8_ROLLOUT_PHASES = [
  { id: 'G8.2', title: 'Production DB 스키마 안전 적용 (4개 G8 테이블 마이그레이션, 기존 데이터 무변경)' },
  { id: 'G8.3', title: '운영 중앙 쿼터 관리자 연결 및 기존 23개 Cron과의 헤더/원장 정합 검증' },
  { id: 'G8.4', title: 'Wave 3·4 16개 수집 단위 중앙 샤드 워커 파일럿 편입' },
  { id: 'G8.5', title: '인천 IC2 및 향후 전국 지역 공통 스케줄러 통합 편입' },
] as const;
