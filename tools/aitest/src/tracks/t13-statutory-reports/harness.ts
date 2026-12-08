/**
 * t13 harness: stack context, read-only source SQL, API calls as a given
 * principal, case recording and finding drafts.
 *
 * Source rows are read as the bootstrap superuser in a READ ONLY transaction
 * and always filtered by tenant id explicitly (program plan, t13). Seed SQL
 * (seed-extra.ts) runs as the migrator, which is subject to RLS like the app.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type pg from 'pg';

import {
  run,
  withPg,
  type ApiClient,
  type FindingsWriter,
  type Principal,
  type ResultsRecorder,
  type StackContext,
  type TenantKey,
} from '../../foundation/index.js';

import { FINDING_DEFS, type FindingKey } from './findings-catalogue.js';

export const S = '00000000-0000-4000-8000-00000000a501';
export const CERT = '00000000-0000-4000-8000-00000000ce27';
export const TZ = 'Asia/Kolkata';

export interface RawResponse {
  status: number;
  contentType: string;
  headers: Record<string, string>;
  buf: Buffer;
  text: string;
}

interface Draft {
  key: FindingKey;
  cases: string[];
  actual: string[];
}

export interface T13 {
  ctx: StackContext;
  rec: ResultsRecorder;
  findings: FindingsWriter;
  drafts: Map<FindingKey, Draft>;
  /** Per-report evidence for results.md (row counts, files). */
  evidence: Record<string, unknown>;
  outDir: string;
}

export function createHarness(
  ctx: StackContext,
  rec: ResultsRecorder,
  findings: FindingsWriter,
): T13 {
  return { ctx, rec, findings, drafts: new Map(), evidence: {}, outDir: ctx.outDir };
}

/** Read-only source query as the bootstrap superuser. */
export async function q<T = Record<string, unknown>>(
  h: T13,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withPg(h.ctx.db.bootstrapUrl(), async (c: pg.Client) => {
    await c.query('BEGIN READ ONLY');
    try {
      const r = await c.query(text, params);
      return r.rows as T[];
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

/** Seed SQL as the migrator inside one transaction with the tenant GUC bound. */
export async function migratorTx(
  h: T13,
  tenantId: string,
  fn: (c: pg.Client) => Promise<void>,
): Promise<void> {
  await withPg(h.ctx.db.migratorUrl(), async (c: pg.Client) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      await fn(c);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  });
}

/** psql -f <repo file> as the migrator; credentials only in the child environment. */
export async function psqlFile(h: T13, file: string, pgOptions?: string): Promise<string> {
  const u = new URL(h.ctx.db.migratorUrl());
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PGHOST: u.hostname,
    PGPORT: u.port,
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: u.pathname.slice(1),
    ...(pgOptions ? { PGOPTIONS: pgOptions } : {}),
  };
  const r = await run(
    'psql',
    ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', join(h.ctx.state.repoRoot, file)],
    {
      env,
    },
  );
  if (r.code !== 0) throw new Error(`psql ${file} -> exit ${r.code}: ${r.stderr.slice(-400)}`);
  return r.stderr;
}

export function staff(h: T13, role: string, tenant: TenantKey = 'S'): Principal {
  return h.ctx.tokens.principal(role, tenant, { institutions: 'all' });
}

/** Principal for a tenant outside the foundation's TenantKey set (the cert tenant). */
export function principalFor(
  tenantId: string,
  role: string,
  sub = `aitest-t13-${role}`,
): Principal {
  return { sub, tenantId, roles: [role], email: `${sub}@aitest.test`, displayName: sub };
}

export function api(h: T13, p: Principal): ApiClient {
  return h.ctx.api().as(p);
}

/** GET/POST returning raw bytes (CSV/XLSX/PDF/HTML downloads). */
export async function raw(
  h: T13,
  p: Principal,
  path: string,
  o: { method?: string; body?: unknown; query?: Record<string, string> } = {},
): Promise<RawResponse> {
  const url = h.ctx.api().url(path, o.query);
  try {
    const res = await fetch(url, {
      method: o.method ?? 'GET',
      headers: {
        authorization: `Bearer ${h.ctx.tokens.mint(p)}`,
        'x-tenant-id': p.tenantId,
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    return {
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      headers,
      buf,
      text: buf.toString('utf8'),
    };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return { status: 0, contentType: '', headers: {}, buf: Buffer.from(text), text };
  }
}

export function brief(r: { status: number; text: string }): string {
  return `${r.status} ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`;
}

/**
 * Records one case. A failing (or pending-fix) case is attached to the draft
 * finding named by `finding`; cases without one fall into `unexpected`.
 */
export function check(
  h: T13,
  caseId: string,
  ok: boolean,
  detail: string,
  finding: FindingKey = 'unexpected',
): boolean {
  const outcome = h.rec.record(caseId, ok, { detail: detail.slice(0, 900) });
  // A pending case that passed this run keeps its named finding (and id) until the restore
  // step removes it from pending-fixes.json; its row says it passed.
  const keep =
    outcome === 'fail' ||
    outcome === 'pending-fix' ||
    (outcome === 'fixed-pending-restore' && finding !== 'unexpected');
  if (keep) {
    const d = h.drafts.get(finding) ?? { key: finding, cases: [], actual: [] };
    d.cases.push(caseId);
    const note = outcome === 'fixed-pending-restore' ? ' (passed this run)' : '';
    d.actual.push(`${caseId}${note}: ${detail.slice(0, 240)}`);
    h.drafts.set(finding, d);
  }
  return ok;
}

export function skip(h: T13, caseId: string, reason: string): void {
  h.rec.record(caseId, 'skip', { reason });
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Writes findings (one per draft, in catalogue severity order) and case-findings.json. */
export function writeOutputs(h: T13): void {
  const keys = [...h.drafts.keys()].sort((a, b) => {
    const da = FINDING_DEFS[a];
    const db = FINDING_DEFS[b];
    return (
      SEVERITY_ORDER[da.severity] - SEVERITY_ORDER[db.severity] ||
      Object.keys(FINDING_DEFS).indexOf(a) - Object.keys(FINDING_DEFS).indexOf(b)
    );
  });
  const map: Record<string, string> = {};
  for (const k of keys) {
    const d = h.drafts.get(k)!;
    const def = FINDING_DEFS[k];
    const f = h.findings.add({
      severity: def.severity,
      category: def.category,
      module: def.module,
      title: def.title,
      evidence: `${def.evidence}; cases: ${d.cases.join(' ')}`,
      expected: def.expected,
      actual: d.actual.slice(0, 4).join(' | '),
      patch: '',
      prc_match: def.prc_match,
    });
    f.patch = `patches/${f.id}.patch`;
    for (const c of d.cases) map[c] = f.id;
  }
  mkdirSync(h.outDir, { recursive: true });
  writeFileSync(join(h.outDir, 'case-findings.json'), `${JSON.stringify(map, null, 2)}\n`);
  writeFileSync(join(h.outDir, 'evidence.json'), `${JSON.stringify(h.evidence, null, 2)}\n`);
}
