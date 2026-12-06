/**
 * GYEONGGI_EXPANSION_G3_ENRICH_APPLY_V1 — 누락 마스터 273개 보완 및 신규 마스터 지오코딩 실행기.
 *
 * 기본 모드: DRY-RUN / READ-ONLY (운영 DB 쓰기 0건).
 * - --dry-run-masters : Wave 1(108개) + 기존 경기 8구(165개) = 273개 Create-Only 후보 및 30,296건 연결 검증
 * - --dry-run-coords  : Wave 1(1,675개 + 보완 108개 = 최대 1,783개) 지오코딩 계획 + 기존 8구 좌표 정밀도 산출
 * - --sample-geocode=5: 무료 소량 표본(기본 5건) Kakao 순방향+역지오코딩 테스트 (DB 쓰기 0건)
 * - --apply-masters   : ALLOW_PROD_DB_WRITE=1 & G3_MASTERS_273_APPROVED=1 필수
 * - --apply-coords    : ALLOW_PROD_DB_WRITE=1 & G3_COORDS_APPLY_APPROVED=1 필수
 */

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

const MAIN_REPO_DIR = 'D:/anti2/aaa/real-estate-app';
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../.env.local'), quiet: true });
if (!process.env.DATABASE_URL || !process.env.NEXT_PUBLIC_KAKAO_MAP_API_KEY) {
  dotenv.config({ path: path.join(MAIN_REPO_DIR, '.env'), quiet: true });
  dotenv.config({ path: path.join(MAIN_REPO_DIR, '.env.local'), quiet: true });
}

import { PrismaClient } from '@prisma/client';
import {
  GYEONGGI_EXISTING_8_DISTRICTS,
  GYEONGGI_WAVE1_DISTRICTS,
  GYEONGGI_WAVE2_DISTRICTS,
  GYEONGGI_WAVE2_BH_DISTRICTS,
  GYEONGGI_WAVE3_DISTRICTS,
  GYEONGGI_WAVE4_DISTRICTS,
} from '../src/lib/sync/gyeonggi-g2-plan';
import { getRegionByLawdCd } from '../src/lib/region/registry';
import {
  buildG3GeocodingPlan,
  planRentMasterEnrichment,
  type G3UnlinkedRentComplexSummary,
} from '../src/lib/sync/gyeonggi-g3-enrichment';
import { classifyForward, ggVerifyReverseLot, gyeonggiSigungu } from './national-backfill/gyeonggi-master-seed-logic';

function getKakaoRestKey(): string {
  const k = (process.env.KAKAO_REST_API_KEY || process.env.KAKAO_CLIENT_ID || '').trim();
  if (!k) {
    throw new Error('KAKAO_REST_API_KEY_MISSING: KAKAO_REST_API_KEY 또는 KAKAO_CLIENT_ID가 필요합니다 (JS 키 사용 금지).');
  }
  return k;
}

async function safeKakaoSearchAddress(query: string, restKey: string) {
  const res = await fetch(
    `https://dapi.kakao.com/v2/local/search/address.json?query=${encodeURIComponent(query)}&size=10`,
    { headers: { Authorization: `KakaoAK ${restKey}` }, signal: AbortSignal.timeout(10000) }
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`KAKAO_INVALID_JSON:HTTP_${res.status}`);
  }
  if (!res.ok || !Array.isArray(json?.documents)) {
    throw new Error(`KAKAO_HTTP_${res.status}:${json?.msg || json?.errorType || 'NO_DOCUMENTS_ARRAY'}`);
  }
  return {
    status: res.status,
    rateRemain: res.headers.get('x-ratelimit-remaining'),
    documents: json.documents,
  };
}

async function safeKakaoReverseGeocode(lat: number, lng: number, restKey: string) {
  const res = await fetch(
    `https://dapi.kakao.com/v2/local/geo/coord2address.json?x=${lng}&y=${lat}`,
    { headers: { Authorization: `KakaoAK ${restKey}` }, signal: AbortSignal.timeout(10000) }
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`KAKAO_REV_INVALID_JSON:HTTP_${res.status}`);
  }
  if (!res.ok || !Array.isArray(json?.documents)) {
    throw new Error(`KAKAO_REV_HTTP_${res.status}:${json?.msg || json?.errorType || 'NO_DOCUMENTS_ARRAY'}`);
  }
  return {
    status: res.status,
    documents: json.documents,
  };
}

const IS_WAVE2 = process.argv.some((a) => a === '--wave=wave2');
const IS_WAVE2_BH = process.argv.some((a) => a === '--wave=wave2-bh');
const IS_WAVE3 = process.argv.some((a) => a === '--wave=wave3');
const IS_WAVE4 = process.argv.some((a) => a === '--wave=wave4');
const TARGET_EXPANSION_DISTRICTS = IS_WAVE4
  ? GYEONGGI_WAVE4_DISTRICTS
  : IS_WAVE3
    ? GYEONGGI_WAVE3_DISTRICTS
    : IS_WAVE2_BH
      ? GYEONGGI_WAVE2_BH_DISTRICTS
      : IS_WAVE2
        ? GYEONGGI_WAVE2_DISTRICTS
        : GYEONGGI_WAVE1_DISTRICTS;
const TARGET_SUPPLEMENT_DISTRICTS = IS_WAVE2 || IS_WAVE2_BH || IS_WAVE3 || IS_WAVE4 ? [] : GYEONGGI_EXISTING_8_DISTRICTS;
const STATE_DIR = path.resolve(
  __dirname,
  IS_WAVE4
    ? '../tmp/gyeonggi-g7-enrich'
    : IS_WAVE3
      ? '../tmp/gyeonggi-g6-enrich'
      : IS_WAVE2_BH
        ? '../tmp/gyeonggi-g5-bh-enrich'
        : IS_WAVE2
          ? '../tmp/gyeonggi-g5-enrich'
          : '../tmp/gyeonggi-g3-enrich'
);
const MANIFESTS_DIR = path.join(STATE_DIR, 'manifests');

function writeJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(`${filePath}.tmp`, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(`${filePath}.tmp`, filePath);
}

async function analyzeMissing273Masters(prisma: PrismaClient) {
  const wave1 = [...TARGET_EXPANSION_DISTRICTS];
  const g8 = [...TARGET_SUPPLEMENT_DISTRICTS];
  const allTarget = [...wave1, ...g8];

  const rows: any[] = await prisma.$queryRawUnsafe(`
    SELECT
      r.lawd_cd,
      r.apt_seq,
      MAX(r.apt_name) AS apt_name,
      MAX(r.dong) AS dong,
      MAX(r.jibun) AS jibun,
      MAX(r.build_year) AS build_year,
      COUNT(*)::int AS rent_count
    FROM apartment_rent_histories r
    WHERE r.lawd_cd = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM apartment_masters m WHERE m.apt_seq = r.apt_seq)
    GROUP BY r.lawd_cd, r.apt_seq
    ORDER BY rent_count DESC
  `, allTarget);

  const existingMasters = await prisma.apartmentMaster.findMany({
    where: { sggCd: { in: allTarget } },
    select: { aptSeq: true, sggCd: true, umdName: true, jibun: true },
  });

  const existingSeqs = new Set(existingMasters.map((m) => m.aptSeq).filter((s): s is string => Boolean(s)));
  const existingJibuns = new Set(
    existingMasters
      .filter((m) => m.sggCd && m.umdName && m.jibun)
      .map((m) => `${m.sggCd}|${m.umdName}|${m.jibun}`)
  );

  const summaries: G3UnlinkedRentComplexSummary[] = rows.map((r) => ({
    lawdCd: r.lawd_cd,
    aptSeq: r.apt_seq,
    aptName: r.apt_name,
    dong: r.dong,
    jibun: r.jibun,
    buildYear: r.build_year != null ? Number(r.build_year) : null,
    rentCount: Number(r.rent_count),
  }));

  return planRentMasterEnrichment(summaries, existingSeqs, existingJibuns);
}

async function run() {
  const args = process.argv.slice(2);
  const sampleArg = args.find((a) => a.startsWith('--sample-geocode='));
  const sampleCount = sampleArg ? Number(sampleArg.split('=')[1]) : 0;
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limitCount = limitArg ? Number(limitArg.split('=')[1]) : null;
  const applyMasters = args.includes('--apply-masters');
  const applyCoords = args.includes('--apply-coords');

  const mastersApproved = IS_WAVE4
    ? process.env.G7_MASTERS_APPROVED === '1'
    : IS_WAVE3
      ? process.env.G6_MASTERS_APPROVED === '1'
      : IS_WAVE2_BH
        ? process.env.G5D_BH_MASTERS_APPROVED === '1'
        : IS_WAVE2
          ? process.env.G5_MASTERS_164_APPROVED === '1'
          : process.env.G3_MASTERS_273_APPROVED === '1';
  const coordsApproved = IS_WAVE4
    ? process.env.G7_COORDS_APPROVED === '1'
    : IS_WAVE3
      ? process.env.G6_COORDS_APPROVED === '1'
      : IS_WAVE2_BH
        ? process.env.G5D_BH_COORDS_APPROVED === '1'
        : IS_WAVE2
          ? process.env.G5_COORDS_APPLY_APPROVED === '1'
          : process.env.G3_COORDS_APPLY_APPROVED === '1';

  if (applyMasters && (process.env.ALLOW_PROD_DB_WRITE !== '1' || !mastersApproved)) {
    throw new Error('BLOCKED_FOR_APPLY_MASTERS: 명시적 승인 환경변수가 필요합니다.');
  }
  if (applyCoords && (process.env.ALLOW_PROD_DB_WRITE !== '1' || !coordsApproved)) {
    throw new Error('BLOCKED_FOR_APPLY_COORDS: 명시적 승인 환경변수가 필요합니다.');
  }

  const prisma = new PrismaClient();

  const masterPlan = await analyzeMissing273Masters(prisma);
  const wave1Candidates = masterPlan.candidates.filter((c) =>
    (TARGET_EXPANSION_DISTRICTS as readonly string[]).includes(c.sggCd)
  );
  const g8Candidates = masterPlan.candidates.filter((c) =>
    (TARGET_SUPPLEMENT_DISTRICTS as readonly string[]).includes(c.sggCd)
  );

  const wave1Masters = await prisma.apartmentMaster.findMany({
    where: { sggCd: { in: [...TARGET_EXPANSION_DISTRICTS] }, aptSeq: { not: null } },
    select: {
      id: true,
      aptSeq: true,
      name: true,
      sggCd: true,
      umdName: true,
      jibun: true,
      latitude: true,
      longitude: true,
      geocodeQuality: true,
    },
  });

  const g8CoordBreakdown = await prisma.apartmentMaster.groupBy({
    by: ['geocodeQuality'],
    where: { sggCd: { in: [...GYEONGGI_EXISTING_8_DISTRICTS] } },
    _count: true,
  });

  const coordPlan = buildG3GeocodingPlan(
    wave1Masters.map((m) => ({
      id: m.id,
      aptSeq: m.aptSeq!,
      name: m.name,
      sggCd: m.sggCd!,
      umdName: m.umdName,
      jibun: m.jibun,
      latitude: m.latitude,
      longitude: m.longitude,
      geocodeQuality: m.geocodeQuality,
    }))
  );

  const sampleResults: Array<{
    aptSeq: string;
    query: string;
    forwardStatus: string;
    reverseVerified: boolean;
    lat: number | null;
    lng: number | null;
    callsUsed: number;
  }> = [];

  if (sampleCount > 0) {
    const restKey = getKakaoRestKey();
    const slice = coordPlan.queries.slice(0, Math.min(sampleCount, 10));
    for (const q of slice) {
      const m = wave1Masters.find((x) => x.aptSeq === q.aptSeq)!;
      let callsUsed = 0;
      let forwardStatus = 'UNKNOWN';
      let reverseVerified = false;
      let lat: number | null = null;
      let lng: number | null = null;

      try {
        const fullSigungu = gyeonggiSigungu(m.sggCd ?? '') ?? getRegionByLawdCd(m.sggCd ?? '')?.name ?? '';
        const lotTarget = {
          sigungu: fullSigungu,
          dong: m.umdName ?? '',
          jibun: m.jibun ?? '',
        };
        const fwd = await safeKakaoSearchAddress(q.addressQuery, restKey);
        callsUsed++;
        const fwdClass = classifyForward(fwd.documents as any, lotTarget);
        forwardStatus = fwdClass.status;
        if (fwdClass.status === 'EXACT' && fwdClass.lat != null && fwdClass.lng != null) {
          const rev = await safeKakaoReverseGeocode(fwdClass.lat, fwdClass.lng, restKey);
          callsUsed++;
          const revOk = ggVerifyReverseLot(rev.documents[0] ?? null, lotTarget);
          reverseVerified = revOk === 'VERIFIED';
          if (reverseVerified) {
            lat = fwdClass.lat;
            lng = fwdClass.lng;
          }
        }
      } catch (err: any) {
        forwardStatus = `ERROR:${err?.message || err}`;
      }

      sampleResults.push({
        aptSeq: q.aptSeq,
        query: q.addressQuery,
        forwardStatus,
        reverseVerified,
        lat,
        lng,
        callsUsed,
      });
    }
  }

  if (applyMasters) {
    const runId = `g3-apply-masters-${Date.now()}-${randomBytes(2).toString('hex')}`;
    const slice = limitCount != null ? masterPlan.candidates.slice(0, limitCount) : masterPlan.candidates;
    const beforeCount = await prisma.apartmentMaster.count({
      where: { sggCd: { in: [...GYEONGGI_WAVE1_DISTRICTS, ...GYEONGGI_EXISTING_8_DISTRICTS] } },
    });

    const data = slice.map((c) => ({
      aptSeq: c.aptSeq,
      name: c.name,
      normalizedName: c.normalizedName,
      sido: c.sido,
      sigungu: c.sigungu,
      sggCd: c.sggCd,
      umdName: c.umdName,
      jibun: c.jibun,
      buildYear: c.buildYear,
      latitude: null,
      longitude: null,
      geocodeQuality: null,
    }));

    const res = data.length > 0
      ? await prisma.apartmentMaster.createMany({ data, skipDuplicates: true })
      : { count: 0 };

    const insertedRows = data.length > 0
      ? await prisma.apartmentMaster.findMany({
          where: { aptSeq: { in: data.map((d) => d.aptSeq) } },
          select: { id: true, aptSeq: true, sggCd: true },
        })
      : [];

    const afterCount = await prisma.apartmentMaster.count({
      where: { sggCd: { in: [...GYEONGGI_WAVE1_DISTRICTS, ...GYEONGGI_EXISTING_8_DISTRICTS] } },
    });

    writeJson(path.join(MANIFESTS_DIR, `${runId}.json`), {
      runId,
      mode: 'APPLY_MASTERS',
      plannedCount: slice.length,
      insertedCount: res.count,
      beforeCount,
      afterCount,
      insertedIds: insertedRows.map((r) => r.id),
      insertedAptSeqs: insertedRows.map((r) => r.aptSeq),
    });

    console.log(
      JSON.stringify(
        {
          runId,
          mode: 'APPLY_MASTERS',
          plannedCount: slice.length,
          insertedCount: res.count,
          beforeCount,
          afterCount,
        },
        null,
        2
      )
    );
    await prisma.$disconnect();
    return;
  }

  if (applyCoords) {
    const runId = `g3-apply-coords-${Date.now()}-${randomBytes(2).toString('hex')}`;
    const restKey = getKakaoRestKey();
    const cpPath = path.join(STATE_DIR, 'coord-checkpoint.json');
    const cp: {
      totalCallsUsed: number;
      results: Record<string, { status: string; reverseVerified: boolean; lat: number | null; lng: number | null; at: string }>;
    } = fs.existsSync(cpPath)
      ? JSON.parse(fs.readFileSync(cpPath, 'utf8'))
      : { totalCallsUsed: 0, results: {} };

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const maxCallsBudget = IS_WAVE4 ? 1600 : IS_WAVE3 ? 4200 : IS_WAVE2_BH ? 2994 : IS_WAVE2 ? 3830 : 3566;
    const updatedManifest: Array<{
      id: number;
      aptSeq: string;
      prevLat: number | null;
      prevLng: number | null;
      prevQuality: string | null;
      newLat: number;
      newLng: number;
      newQuality: 'exact';
    }> = [];

    let attempted = 0;
    let verifiedCount = 0;
    let failedCount = 0;
    let updatedCount = 0;
    let updateFailedCount = 0;
    let runCallsUsed = 0;
    let consecutiveApiErrors = 0;
    let stoppedReason: string | null = null;

    const queries = limitCount != null ? coordPlan.queries.slice(0, limitCount) : coordPlan.queries;

    for (const q of queries) {
      if (cp.results[q.aptSeq]) continue;
      if (cp.totalCallsUsed + 2 > maxCallsBudget) {
        stoppedReason = `CALL_CAP_REACHED:${cp.totalCallsUsed}/${maxCallsBudget}`;
        break;
      }
      if (consecutiveApiErrors >= 5) {
        stoppedReason = `CONSECUTIVE_API_ERRORS:${consecutiveApiErrors}`;
        break;
      }

      const m = wave1Masters.find((x) => x.aptSeq === q.aptSeq);
      if (!m || m.latitude != null || m.longitude != null) continue;

      attempted++;
      await sleep(60);

      try {
        const fullSigungu = gyeonggiSigungu(m.sggCd ?? '') ?? getRegionByLawdCd(m.sggCd ?? '')?.name ?? '';
        const lotTarget = { sigungu: fullSigungu, dong: m.umdName ?? '', jibun: m.jibun ?? '' };
        const fwd = await safeKakaoSearchAddress(q.addressQuery, restKey);
        cp.totalCallsUsed++;
        runCallsUsed++;
        consecutiveApiErrors = 0;

        const fwdClass = classifyForward(fwd.documents as any, lotTarget);
        if (fwdClass.status === 'EXACT' && fwdClass.lat != null && fwdClass.lng != null) {
          await sleep(60);
          const rev = await safeKakaoReverseGeocode(fwdClass.lat, fwdClass.lng, restKey);
          cp.totalCallsUsed++;
          runCallsUsed++;
          const revOk = ggVerifyReverseLot(rev.documents[0] ?? null, lotTarget);
          if (revOk === 'VERIFIED') {
            verifiedCount++;
            try {
              const upd = await prisma.apartmentMaster.updateMany({
                where: { id: m.id, latitude: null, longitude: null },
                data: {
                  latitude: fwdClass.lat,
                  longitude: fwdClass.lng,
                  geocodeQuality: 'exact',
                },
              });
              if (upd.count === 1) {
                updatedCount++;
                updatedManifest.push({
                  id: m.id,
                  aptSeq: q.aptSeq,
                  prevLat: m.latitude,
                  prevLng: m.longitude,
                  prevQuality: m.geocodeQuality,
                  newLat: fwdClass.lat,
                  newLng: fwdClass.lng,
                  newQuality: 'exact',
                });
              }
            } catch {
              updateFailedCount++;
            }
            cp.results[q.aptSeq] = {
              status: 'VERIFIED',
              reverseVerified: true,
              lat: fwdClass.lat,
              lng: fwdClass.lng,
              at: new Date().toISOString(),
            };
          } else {
            failedCount++;
            cp.results[q.aptSeq] = {
              status: revOk,
              reverseVerified: false,
              lat: null,
              lng: null,
              at: new Date().toISOString(),
            };
          }
        } else {
          failedCount++;
          cp.results[q.aptSeq] = {
            status: fwdClass.status,
            reverseVerified: false,
            lat: null,
            lng: null,
            at: new Date().toISOString(),
          };
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (msg.includes('HTTP_429')) {
          stoppedReason = `HTTP_429_QUOTA_STOP`;
          break;
        }
        consecutiveApiErrors++;
        failedCount++;
        cp.results[q.aptSeq] = {
          status: `ERROR:${msg}`,
          reverseVerified: false,
          lat: null,
          lng: null,
          at: new Date().toISOString(),
        };
      }

      if (attempted % 25 === 0) {
        writeJson(cpPath, cp);
        console.log(`[apply-coords] attempted=${attempted} verified=${verifiedCount} failed=${failedCount} updated=${updatedCount} calls=${cp.totalCallsUsed}/${maxCallsBudget}`);
      }
    }

    writeJson(cpPath, cp);
    writeJson(path.join(MANIFESTS_DIR, `${runId}.json`), {
      runId,
      mode: 'APPLY_COORDS',
      attempted,
      verifiedCount,
      failedCount,
      updatedCount,
      updateFailedCount,
      runCallsUsed,
      totalCallsUsed: cp.totalCallsUsed,
      stoppedReason,
      updatedManifest,
    });

    console.log(
      JSON.stringify(
        {
          runId,
          mode: 'APPLY_COORDS',
          attempted,
          verifiedCount,
          failedCount,
          updatedCount,
          updateFailedCount,
          runCallsUsed,
          totalCallsUsed: cp.totalCallsUsed,
          stoppedReason,
        },
        null,
        2
      )
    );
    await prisma.$disconnect();
    return;
  }

  const runId = `g3-enrich-dryrun-${Date.now()}-${randomBytes(2).toString('hex')}`;
  writeJson(path.join(MANIFESTS_DIR, `${runId}.json`), {
    runId,
    mode: 'DRY_RUN',
    dbWritesExecuted: 0,
    master273Summary: {
      totalCandidates: masterPlan.candidates.length,
      wave1Candidates: wave1Candidates.length,
      g8Candidates: g8Candidates.length,
      sameJibunDiffAptSeq: masterPlan.candidates.filter((c) => c.cause === 'DIFFERENT_APTSEQ_SAME_JIBUN').length,
      unmatchableCount: masterPlan.unmatchableCount,
      deterministicLinkableRows: masterPlan.deterministicLinkableRows,
    },
    coordSummary: {
      wave1ExistingMasters: coordPlan.totalMasters,
      wave1PlusMissingRentMastersMax: coordPlan.totalMasters + wave1Candidates.length,
      kakaoCallsFor1675: coordPlan.estimatedKakaoApiCalls,
      kakaoCallsFor1783Max: (coordPlan.kakaoGeocodingRequiredCount + wave1Candidates.length) * 2,
      g8CoordBreakdown,
    },
    sampleResults,
  });

  console.log(
    JSON.stringify(
      {
        mode: 'DRY_RUN',
        dbWritesExecuted: 0,
        master273: {
          totalCandidates: masterPlan.candidates.length,
          wave1Candidates: wave1Candidates.length,
          g8Candidates: g8Candidates.length,
          sameJibunDiffAptSeq: masterPlan.candidates.filter((c) => c.cause === 'DIFFERENT_APTSEQ_SAME_JIBUN').length,
          unmatchableCount: masterPlan.unmatchableCount,
          deterministicLinkableRows: masterPlan.deterministicLinkableRows,
        },
        coords: {
          wave1Total: coordPlan.totalMasters,
          alreadyVerified: coordPlan.alreadyVerifiedCount,
          kakaoRequiredFor1675: coordPlan.kakaoGeocodingRequiredCount,
          estimatedCallsFor1675: coordPlan.estimatedKakaoApiCalls,
          maxWith108MissingMasters: coordPlan.kakaoGeocodingRequiredCount + wave1Candidates.length,
          estimatedCallsFor1783: (coordPlan.kakaoGeocodingRequiredCount + wave1Candidates.length) * 2,
          g8CoordBreakdown,
        },
        sampleResults,
      },
      null,
      2
    )
  );

  await prisma.$disconnect();
}

run().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
