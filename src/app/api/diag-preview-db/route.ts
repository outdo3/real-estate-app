// TEMPORARY (STEP 5.1) — Preview DB 연결 진단. 개발 브랜치 전용, main 병합 금지, 진단 후 제거한다.
// Preview 런타임에서만, 토큰 해시가 맞을 때만 응답한다. 비밀번호·전체 접속 문자열은 절대 내보내지 않는다.
import { NextResponse } from 'next/server';
import { createHash } from 'crypto';
import net from 'net';
import dns from 'dns/promises';
import { PrismaClient } from '@prisma/client';
import { resolveRuntimeDatabaseUrl } from '@/lib/db-url-policy';

export const dynamic = 'force-dynamic';
const TOKEN_SHA256 = 'b8ab28a95c102818da736ac2bfe292b34e8a9bd2fec95862b5ed45b30e65a1f4';

export async function GET(request: Request) {
  const token = request.headers.get('x-diag') ?? '';
  if (process.env.VERCEL_ENV !== 'preview' || createHash('sha256').update(token).digest('hex') !== TOKEN_SHA256) {
    return new NextResponse('not found', { status: 404 });
  }
  const { url, source } = resolveRuntimeDatabaseUrl(process.env as Record<string, string | undefined>);
  const out: Record<string, unknown> = { vercelEnv: process.env.VERCEL_ENV, region: process.env.VERCEL_REGION, source };
  if (!url) return NextResponse.json(out);
  const u = new URL(url);
  out.host = u.hostname;
  out.port = u.port || '(default)';
  out.role = decodeURIComponent(u.username).split('.')[0];
  out.hasProjectSuffix = decodeURIComponent(u.username).includes('.');
  out.db = u.pathname;
  out.params = Object.fromEntries([...u.searchParams.entries()].map(([k, v]) => [k, ['pgbouncer', 'connection_limit', 'sslmode', 'connect_timeout', 'pool_timeout', 'statement_cache_size', 'schema'].includes(k) ? v : '(set)']));
  try {
    const t0 = Date.now();
    const a = await dns.lookup(u.hostname, { all: true });
    out.dns = { ms: Date.now() - t0, addrs: a.map((x) => x.family + ':' + x.address.replace(/\.\d+$/, '.x')) };
  } catch (e) {
    out.dns = { error: (e as Error).message.slice(0, 80) };
  }
  out.tcp = await new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: u.hostname, port: Number(u.port || 5432), timeout: 8000 }, () => { s.destroy(); resolve({ ok: true, ms: Date.now() - t0 }); });
    s.on('error', (e) => resolve({ ok: false, code: (e as NodeJS.ErrnoException).code, ms: Date.now() - t0 }));
    s.on('timeout', () => { s.destroy(); resolve({ ok: false, code: 'TIMEOUT', ms: Date.now() - t0 }); });
  });
  const attempts: unknown[] = [];
  for (let i = 0; i < 2; i++) {
    const p = new PrismaClient({ datasources: { db: { url } } });
    const t0 = Date.now();
    try {
      const r = await p.$queryRawUnsafe<{ u: string; ro: string }[]>("select current_user u, current_setting('default_transaction_read_only') ro");
      attempts.push({ ok: true, ms: Date.now() - t0, user: String(r[0].u).split('.')[0], readOnly: r[0].ro });
    } catch (e) {
      const err = e as { code?: string; errorCode?: string; message?: string };
      attempts.push({ ok: false, ms: Date.now() - t0, code: err.code ?? err.errorCode, msg: String(err.message ?? '').split('\n').filter(Boolean).pop()?.replace(/postgres(ql)?:\/\/\S+/g, '[url]').slice(0, 160) });
    }
    await p.$disconnect();
  }
  out.prismaAttempts = attempts;
  return NextResponse.json(out);
}
