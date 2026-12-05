// GYEONGGI_EXPANSION_G1 — 경기도 전체 42개 MOLIT leaf 시군구 데이터 완전성 읽기 전용 진단 스크립트.
// 쓰기·외부 API 호출 없음(Prisma SELECT/GROUP BY만 사용).
import { prisma } from '@/lib/prisma';
import { getRegionByLawdCd } from '@/lib/region/registry';
import {
  GYEONGGI_ALL_LEAF_LAWDCDS,
  evaluateGyeonggiDistrictReadiness,
} from '@/lib/region/gyeonggi-g1-readiness';

async function main() {
  const [masters, sales, rents, cells, features] = await Promise.all([
    prisma.$queryRaw<
      { sgg_cd: string; master_count: number; coord_count: number; exact_coord_count: number; household_count: number }[]
    >`
      SELECT
        sgg_cd,
        COUNT(*)::int AS master_count,
        COUNT(*) FILTER (WHERE latitude IS NOT NULL AND longitude IS NOT NULL)::int AS coord_count,
        COUNT(*) FILTER (WHERE geocode_quality IN ('EXACT', 'HIGH'))::int AS exact_coord_count,
        COUNT(*) FILTER (WHERE total_households IS NOT NULL)::int AS household_count
      FROM apartment_masters
      WHERE sgg_cd LIKE '41%'
      GROUP BY sgg_cd
    `,
    prisma.$queryRaw<{ lawd_cd: string; sale_count: number; sale_with_aptseq: number }[]>`
      SELECT
        lawd_cd,
        COUNT(*)::int AS sale_count,
        COUNT(*) FILTER (WHERE apt_seq IS NOT NULL AND apt_seq <> '')::int AS sale_with_aptseq
      FROM apartment_trade_histories
      WHERE lawd_cd LIKE '41%'
      GROUP BY lawd_cd
    `,
    prisma.$queryRaw<{ lawd_cd: string; rent_count: number; rent_with_aptseq: number }[]>`
      SELECT
        lawd_cd,
        COUNT(*)::int AS rent_count,
        COUNT(*) FILTER (WHERE apt_seq IS NOT NULL AND apt_seq <> '')::int AS rent_with_aptseq
      FROM apartment_rent_histories
      WHERE lawd_cd LIKE '41%'
      GROUP BY lawd_cd
    `,
    prisma.$queryRaw<{ lawd_cd: string; complete_cells: number }[]>`
      SELECT
        lawd_cd,
        COUNT(*) FILTER (WHERE status = 'COMPLETE')::int AS complete_cells
      FROM sync_coverage_cells
      WHERE lawd_cd LIKE '41%' AND dataset = 'SALE'
      GROUP BY lawd_cd
    `,
    prisma.$queryRaw<{ sgg_cd: string; feature_count: number }[]>`
      SELECT m.sgg_cd, COUNT(*)::int AS feature_count
      FROM apartment_location_features f
      JOIN apartment_masters m ON m.apt_seq = f.apt_seq
      WHERE m.sgg_cd LIKE '41%'
      GROUP BY m.sgg_cd
    `,
  ]);

  const masterMap = new Map(masters.map((r) => [r.sgg_cd, r]));
  const saleMap = new Map(sales.map((r) => [r.lawd_cd, r]));
  const rentMap = new Map(rents.map((r) => [r.lawd_cd, r]));
  const cellMap = new Map(cells.map((r) => [r.lawd_cd, r.complete_cells]));
  const featMap = new Map(features.map((r) => [r.sgg_cd, r.feature_count]));

  const rows = GYEONGGI_ALL_LEAF_LAWDCDS.map((lawdCd) => {
    const m = masterMap.get(lawdCd);
    const s = saleMap.get(lawdCd);
    const r = rentMap.get(lawdCd);
    const evalRes = evaluateGyeonggiDistrictReadiness({
      lawdCd,
      masterCount: m?.master_count ?? 0,
      coordCount: m?.coord_count ?? 0,
      exactCoordCount: m?.exact_coord_count ?? 0,
      householdCount: m?.household_count ?? 0,
      saleCount: s?.sale_count ?? 0,
      saleWithAptSeqCount: s?.sale_with_aptseq ?? 0,
      saleCompleteCells: cellMap.get(lawdCd) ?? 0,
      rentCount: r?.rent_count ?? 0,
      rentWithAptSeqCount: r?.rent_with_aptseq ?? 0,
      locationFeatureCount: featMap.get(lawdCd) ?? 0,
      schoolCount: 0,
      presaleCount: 0,
    });
    return {
      name: getRegionByLawdCd(lawdCd)?.fullName ?? lawdCd,
      ...evalRes,
    };
  });

  console.log(JSON.stringify({ totalLeafDistricts: rows.length, rows }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
