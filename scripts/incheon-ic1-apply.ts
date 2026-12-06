/**
 * INCHEON_EXPANSION_IC1_APPLY_V1 — 인천광역시 IC1 실데이터 적재 실행기 (하드 게이트 적용).
 *
 * 기존 경기도 syncOneSaleCell / syncOneRentCell 엔진을 재사용하며,
 * 체크포인트(tmp/incheon-ic1-apply)는 G7(tmp/gyeonggi-g7-apply)과 완전히 격리된다.
 *
 * 실행 차단:
 *   ALLOW_PROD_DB_WRITE=1 및 IC1_WAVE1_APPLY_APPROVED=1 (또는 IC1_WAVE2_APPLY_APPROVED=1)
 *   환경변수가 모두 설정되지 않으면 즉시 BLOCKED_FOR_APPLY로 종료한다.
 */

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });
dotenv.config({ path: path.resolve(__dirname, '../.env.local'), override: true, quiet: true });

import { PrismaClient } from '@prisma/client';
import { syncOneSaleCell } from '../src/lib/sync/sale-sync-core';
import { syncOneRentCell } from '../src/lib/sync/rent-sync-core';
import {
  buildIncheonIc1Wave1Plan,
  buildIncheonIc1Wave2Plan,
  expandIncheonStageCells,
} from '../src/lib/sync/incheon-ic1-plan';

const WAVE_ARG = process.argv.find((a) => a.startsWith('--wave='))?.split('=')[1];
const MODE_ARG = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1];

const IS_WAVE2 = WAVE_ARG === 'wave2';
const CURRENT_INCOMPLETE_YM = '202612';
const STATE_DIR = path.resolve(__dirname, '../tmp/incheon-ic1-apply');
const CHECKPOINT_PATH = path.join(STATE_DIR, 'checkpoint.json');
const QUOTA_LEDGER_PATH = path.join(STATE_DIR, 'quota-ledger.json');
const MANIFESTS_DIR = path.join(STATE_DIR, 'manifests');

interface QuotaLedger {
  maxTotalCalls: number;
  totalCallsUsed: number;
  runs: Array<{
    runId: string;
    mode: string;
    startedAt: string;
    completedAt?: string;
    callsUsed: number;
  }>;
}

interface CheckpointState {
  completedCells: Record<string, {
    status: string;
    inserted: number;
    updated: number;
    fetched: number;
    sourceTotalCount: number | null;
    runId: string;
    at: string;
  }>;
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    }
  } catch {
    // ignore parse error and use fallback
  }
  return fallback;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function main() {
  const approved =
    process.env.ALLOW_PROD_DB_WRITE === '1' &&
    (IS_WAVE2
      ? process.env.IC1_WAVE2_APPLY_APPROVED === '1'
      : process.env.IC1_WAVE1_APPLY_APPROVED === '1');

  if (!approved) {
    throw new Error(
      'BLOCKED_FOR_APPLY: 인천 IC1 운영 DB 적재는 사용자 승인(ALLOW_PROD_DB_WRITE=1 & IC1_WAVE*_APPLY_APPROVED=1) 없이 실행할 수 없습니다.'
    );
  }

  if (MODE_ARG !== 'sale' && MODE_ARG !== 'rent') {
    throw new Error('INVALID_MODE: --mode=sale 또는 --mode=rent 를 지정해야 합니다.');
  }

  const plan = IS_WAVE2 ? buildIncheonIc1Wave2Plan() : buildIncheonIc1Wave1Plan();
  const stage = MODE_ARG === 'sale' ? plan.stages[0] : plan.stages[1];
  const cells = expandIncheonStageCells(stage);

  const defaultMaxCalls = IS_WAVE2 ? 1000 : 2300;
  const ledger = readJson<QuotaLedger>(QUOTA_LEDGER_PATH, {
    maxTotalCalls: defaultMaxCalls,
    totalCallsUsed: 0,
    runs: [],
  });
  const checkpoint = readJson<CheckpointState>(CHECKPOINT_PATH, { completedCells: {} });

  const runId = `ic1-${IS_WAVE2 ? 'w2' : 'w1'}-${MODE_ARG}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const runEntry: QuotaLedger['runs'][number] = {
    runId,
    mode: `${IS_WAVE2 ? 'wave2' : 'wave1'}-${MODE_ARG}`,
    startedAt,
    callsUsed: 0,
  };
  ledger.runs.push(runEntry);

  const prisma = new PrismaClient();
  const manifestCells: Array<{ lawdCd: string; dealYmd: string; status: string; inserted: number; updated: number }> = [];
  const noopLog = () => {};

  try {
    for (const { lawdCd, dealYmd } of cells) {
      const cellKey = `${MODE_ARG.toUpperCase()}:${lawdCd}:${dealYmd}`;
      if (checkpoint.completedCells[cellKey]?.status === 'COMPLETE') {
        continue;
      }
      if (ledger.totalCallsUsed >= ledger.maxTotalCalls) {
        console.log(JSON.stringify({ stoppedReason: 'IC1_QUOTA_CAP_REACHED', totalCallsUsed: ledger.totalCallsUsed }));
        break;
      }

      const res =
        MODE_ARG === 'sale'
          ? await syncOneSaleCell(lawdCd, dealYmd, 'apply', noopLog)
          : await syncOneRentCell(lawdCd, dealYmd, 'apply', [], noopLog);

      if (dealYmd === CURRENT_INCOMPLETE_YM) {
        await prisma.syncCoverageCell.updateMany({
          where: {
            dataset: MODE_ARG === 'sale' ? 'SALE' : 'RENT',
            lawdCd,
            dealYmd,
            status: 'COMPLETE',
          },
          data: { status: 'PARTIAL' },
        });
      }

      const callsThisCell = Math.max(1, Math.ceil((res.fetched ?? 0) / 1000));
      ledger.totalCallsUsed += callsThisCell;
      runEntry.callsUsed += callsThisCell;

      checkpoint.completedCells[cellKey] = {
        status: res.status,
        inserted: res.inserted ?? 0,
        updated: res.updated ?? 0,
        fetched: res.fetched ?? 0,
        sourceTotalCount: res.sourceTotalCount ?? null,
        runId,
        at: new Date().toISOString(),
      };
      manifestCells.push({
        lawdCd,
        dealYmd,
        status: res.status,
        inserted: res.inserted ?? 0,
        updated: res.updated ?? 0,
      });

      writeJson(CHECKPOINT_PATH, checkpoint);
      writeJson(QUOTA_LEDGER_PATH, ledger);
    }
  } finally {
    runEntry.completedAt = new Date().toISOString();
    writeJson(QUOTA_LEDGER_PATH, ledger);
    writeJson(path.join(MANIFESTS_DIR, `${runId}.json`), {
      runId,
      wave: IS_WAVE2 ? 'wave2' : 'wave1',
      mode: MODE_ARG,
      startedAt,
      completedAt: runEntry.completedAt,
      callsUsed: runEntry.callsUsed,
      cells: manifestCells,
    });
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
