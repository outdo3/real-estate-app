/**
 * G8.6_CRON_VERIFY_V1 — G8.6 Production 배포(2026-12-12 14:14 KST) 이후 **첫 자동 수집**을 읽기 전용으로 검증한다.
 *
 * 쓰기 0 · MOLIT 호출 0 · 인천 데이터 변경 0. 비밀·접속 문자열은 출력하지 않는다.
 * 미래 실행 결과를 미리 PASS로 말하지 않는다: 기준 시각(10:45 KST) 전이면 모든 항목을 PENDING으로 보고한다.
 *
 *   ALLOW_PROD_DB_READ=1 npx tsx scripts/audit-g86-cron-verify.ts
 *   (기본 창: 2026-12-13 04:00 KST 이후. 로직 점검용으로 지난 창을 보려면 --window-start=2026-12-11T19:00:00Z --reference)
 *
 * 항목: 수집 단위(부산·서울·경기) · Cron 23개 · 처리 셀/완료 상태 · 원장(APT_SALE/RENT) · 제공자 잔여 최신값 ·
 *       오류 · 부산 일간 리포트 · 인천 비공개 유지.
 */
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
import { PrismaClient } from '@prisma/client';
import { assertProductionDbAccessAllowed } from './_prod-db-guard';
import { buildNationalSyncRegistry } from '../src/lib/sync/national-region-registry';
import { GYEONGGI_WAVE1_LAWDCDS, GYEONGGI_WAVE2_LAWDCDS, isPublicRegionAllowed } from '../src/lib/region/enablement';
import { INCHEON_ALL_11_DISTRICTS } from '../src/lib/region/incheon-ic1-readiness';

type Status = 'PASS' | 'FAIL' | 'PENDING' | 'INFO';
interface Check { name: string; status: Status; detail: string }

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const KST = 9 * 3_600_000;
const WINDOW_START = new Date(arg('window-start') ?? '2026-12-12T19:00:00Z'); // 04:00 KST 2026-12-13
const CUTOFF = new Date(WINDOW_START.getTime() + 6 * 3_600_000 + 45 * 60_000); // 10:45 KST — 오피스텔·recheck Cron 종료 이후
const REFERENCE = process.argv.includes('--reference');
const BASE = process.env.VERIFY_BASE_URL ?? 'https://e-jip.com';
const kstDate = (d: Date) => new Date(d.getTime() + KST).toISOString().slice(0, 10);
const VERIFIED = ['COMPLETE', 'EMPTY_VALID'];

async function http(p: string): Promise<{ code: number; body: string }> {
  try {
    const r = await fetch(BASE + p, { signal: AbortSignal.timeout(45_000) });
    return { code: r.status, body: await r.text() };
  } catch {
    return { code: 0, body: '' };
  }
}

async function main() {
  assertProductionDbAccessAllowed('DIAGNOSTIC', 'audit-g86-cron-verify');
  const now = new Date();
  const pending = !REFERENCE && now < CUTOFF;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean | null, detail: string) =>
    checks.push({ name, status: pending ? 'PENDING' : ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL', detail });

  const registry = buildNationalSyncRegistry();
  const cronUnits = registry.filter((e) => e.cronRegistered).map((e) => e.lawdCd);
  const busan = registry.filter((e) => e.sidoCode === '26').map((e) => e.lawdCd);
  const seoul = registry.filter((e) => e.sidoCode === '11' && e.cronRegistered).map((e) => e.lawdCd);
  const gyeonggi = registry.filter((e) => e.sidoCode === '41' && e.cronRegistered).map((e) => e.lawdCd);
  const rentUnits = new Set<string>([...busan, ...GYEONGGI_WAVE1_LAWDCDS, ...GYEONGGI_WAVE2_LAWDCDS]);
  const ws = WINDOW_START.toISOString();
  const kstDay = kstDate(new Date(CUTOFF.getTime()));

  const prisma = new PrismaClient();
  try {
    const db = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      const q = <T>(sql: string, ...a: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...a);
      return {
        sale: await q<{ lawd_cd: string; n: number; last: Date }>("select lawd_cd, count(*)::int n, max(updated_at) last from sync_coverage_cells where dataset::text='SALE' and updated_at >= $1::timestamptz and status::text = any($2::text[]) group by 1", ws, VERIFIED),
        rent: await q<{ lawd_cd: string; n: number }>("select lawd_cd, count(*)::int n from sync_coverage_cells where dataset::text='RENT' and updated_at >= $1::timestamptz and status::text = any($2::text[]) group by 1", ws, VERIFIED),
        bad: await q<{ dataset: string; status: string; n: number }>("select dataset::text dataset, status::text status, count(*)::int n from sync_coverage_cells where updated_at >= $1::timestamptz and not (status::text = any($2::text[])) group by 1,2", ws, VERIFIED),
        ledger: await q<{ operation_key: string; consumed: number; uncertain: number; reserved: number; rem: number | null; at: Date | null; ok: boolean }>("select operation_key, consumed_calls::int consumed, uncertain_calls::int uncertain, reserved_calls::int reserved, provider_reported_remaining::int rem, provider_reported_at at, provider_reset_confirmed ok from daily_molit_operation_quota_ledgers where kst_date = $1", kstDay),
        errors: await q<{ n: number; sample: string | null }>("select count(*)::int n, max(left(message, 90)) sample from error_logs where created_at >= $1::timestamptz", ws),
        incheon: await q<{ rows: number; cells: number; rent: number; masters: number; cov: number }>(
          `select (select count(*)::int from apartment_trade_histories where lawd_cd >= '28000' and lawd_cd < '29000') rows,
                  (select count(distinct (lawd_cd, deal_ymd))::int from apartment_trade_histories where lawd_cd >= '28000' and lawd_cd < '29000') cells,
                  (select count(*)::int from apartment_rent_histories where lawd_cd >= '28000' and lawd_cd < '29000') rent,
                  (select count(*)::int from apartment_masters where sgg_cd >= '28000' and sgg_cd < '29000') masters,
                  (select count(*)::int from sync_coverage_cells where lawd_cd like '28%') cov`),
        locks: await q<{ n: number }>('select count(*)::int n from sync_distributed_locks'),
      };
    }, { timeout: 90_000 });

    const badTotal = db.bad.reduce((a, r) => a + r.n, 0);
    // 1) 수집 단위
    const saleSet = new Set(db.sale.map((r) => r.lawd_cd));
    const rentSet = new Set(db.rent.map((r) => r.lawd_cd));
    const missing = (codes: string[]) => codes.filter((c) => !saleSet.has(c));
    add('부산 16단위 매매 갱신', missing(busan).length === 0, `갱신 ${busan.length - missing(busan).length}/${busan.length} 누락=[${missing(busan).join(',')}]`);
    add('서울 25단위 매매 갱신', missing(seoul).length === 0, `갱신 ${seoul.length - missing(seoul).length}/${seoul.length} 누락=[${missing(seoul).join(',')}]`);
    add('경기 Cron 단위 매매 갱신', missing(gyeonggi).length === 0, `갱신 ${gyeonggi.length - missing(gyeonggi).length}/${gyeonggi.length} 누락=[${missing(gyeonggi).join(',')}]`);
    const rentMissing = [...rentUnits].filter((c) => !rentSet.has(c));
    // 전월세 Cron은 50초 예산을 쓰고 남은 셀을 다음 실행에서 오래된 순으로 이어 처리한다(순환). 한 번에 전 단위를 요구하지 않는다.
    // 기준: 단위의 70% 이상이 갱신되고 실패 셀이 없다(2026-12-12 실측 34/39 = 87%).
    add('전월세 Cron 단위 갱신(순환 처리)', (rentUnits.size - rentMissing.length) / rentUnits.size >= 0.7 && badTotal === 0, `갱신 ${rentUnits.size - rentMissing.length}/${rentUnits.size} 이번 창에서 아직 순서가 안 온 단위=[${rentMissing.join(',')}]`);
    add('Cron 등록 수집 단위 합계', null, `부산 ${busan.length} + 서울 ${seoul.length} + 경기 ${gyeonggi.length} = ${busan.length + seoul.length + gyeonggi.length} (등록부 cronRegistered ${cronUnits.length})`);

    // 2) 셀 완료 상태
    add('미완료·실패 커버리지 셀', badTotal === 0, badTotal === 0 ? '0건' : JSON.stringify(db.bad));
    const saleCells = db.sale.reduce((a, r) => a + r.n, 0);
    const rentCells = db.rent.reduce((a, r) => a + r.n, 0);
    add('처리 셀 수', null, `매매 ${saleCells}셀 / 전월세 ${rentCells}셀 (04:00 이후 갱신, 검증 완료 상태)`);

    // 3) 원장
    const op = (k: string) => db.ledger.find((l) => l.operation_key === k);
    for (const [k, cells, maxRatio] of [['APT_SALE', saleCells, 2.5], ['APT_RENT', rentCells, 4]] as const) {
      const l = op(k);
      if (!l) { add(`원장 ${k}`, false, '당일 원장 없음'); continue; }
      const used = l.consumed + l.uncertain;
      const fresh = l.at != null && l.at >= WINDOW_START;
      const ratio = cells > 0 ? used / cells : null;
      add(`원장 ${k} 기록·잔여 갱신`, fresh && ratio != null && ratio >= 0.9 && ratio <= maxRatio,
        `consumed=${l.consumed} uncertain=${l.uncertain} reserved=${l.reserved} cells=${cells} 비율=${ratio?.toFixed(2) ?? '-'}(허용 0.9~${maxRatio}: 다중 페이지·재시도 포함) providerRem=${l.rem} 갱신시각=${l.at?.toISOString() ?? '-'} resetConfirmed=${l.ok}`);
      if (l.rem != null) add(`제공자 잔여 ${k}`, l.rem > 2000, `${l.rem} (보호 예산 2,000 위 여유 ${l.rem - 2000}) · 10000−rem−원장=${10_000 - l.rem - used - l.reserved} (원장 밖 추정, 참고)`);
    }
    // 4) 오류
    add('오류 로그 (error_logs)', db.errors[0].n === 0, `${db.errors[0].n}건 ${db.errors[0].sample ? `예: ${db.errors[0].sample}` : ''}`);
    add('분산 락 잔존', db.locks[0].n === 0, `${db.locks[0].n}개`);

    // 5) Cron 23개 · 리포트 · 인천 비공개
    const crons = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8')).crons ?? []).length;
    add('Cron 정의 23개 유지', crons === 23, `vercel.json ${crons}개 (실제 호출 로그는 Vercel 보존 한도로 확인 불가 — 커버리지 갱신으로 간접 확인)`);
    const prev = kstDate(new Date(CUTOFF.getTime() - 86_400_000));
    const rep = await http(`/report/daily/${prev}`);
    const state = /publicationState\\":\\"([A-Z_]+)/.exec(rep.body)?.[1] ?? '-';
    const sus = /backfillState\\":\{\\"suspected\\":(true|false)/.exec(rep.body)?.[1] ?? '-';
    const reportOk = rep.code === 200 && ['READY', 'READY_ZERO'].includes(state) && sus === 'false';
    // 기준 모드의 날짜는 DB가 멈춰 Cron이 실패한 날이라 PREPARING이 정상이다 — 판정하지 않고 보여만 준다.
    add(`부산 일간 리포트 ${prev}`, REFERENCE ? null : reportOk, `HTTP ${rep.code} publicationState=${state} backfillSuspected=${sus}`);
    const inc = db.incheon[0];
    add('인천 데이터 무변경(파일럿 1셀 202건)', inc.rows === 202 && inc.cells === 1 && inc.rent === 0 && inc.masters === 0 && inc.cov === 1, `거래 ${inc.rows}행/${inc.cells}셀 · 전월세 ${inc.rent} · 마스터 ${inc.masters} · 커버리지 ${inc.cov}`);
    const closed = INCHEON_ALL_11_DISTRICTS.every((c) => (['app', 'search', 'map', 'detail', 'report', 'stats', 'supply', 'sitemap', 'seoIndex', 'cronSync'] as const).every((a) => !isPublicRegionAllowed(c, a)));
    const s = await http('/api/search?q=%EB%AF%B8%EC%B6%94%ED%99%80');
    let found = -1;
    try { const j = JSON.parse(s.body); found = (j.apartments?.length ?? 0) + (j.regions?.length ?? 0) + (j.officetels?.length ?? 0); } catch { /* keep -1 */ }
    add('인천 비공개 유지', closed && s.code === 200 && found === 0, `전 축 닫힘=${closed} · 미추홀 검색 HTTP ${s.code} 결과 ${found}건`);
  } finally {
    await prisma.$disconnect();
  }

  const overall: Status = pending ? 'PENDING' : checks.some((c) => c.status === 'FAIL') ? 'FAIL' : 'PASS';
  console.log(JSON.stringify({
    mode: REFERENCE ? 'REFERENCE_RUN (지난 창으로 로직 점검 — 이번 배포 후 Cron 결과가 아니다)' : 'POST_DEPLOY',
    now: now.toISOString(), windowStart: ws, verifiableAfter: CUTOFF.toISOString(), overall,
    note: pending ? '아직 기준 시각 전이다 — 어떤 항목도 PASS로 말하지 않는다.' : undefined,
    checks,
  }, null, 2));
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
