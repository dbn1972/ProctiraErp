/**
 * Export sink:
 * - report catalogue exports generated through POST /api/v1/reports/generate
 *   for every catalogue report and format, downloaded and searched for
 *   canaries, as admin and then as every role (entitlement × content);
 * - the walked GET export routes (EXPORT_ROUTE in api.ts) that returned
 *   identifiers or health data are requested once more as admin to check
 *   that the access left an audit trail (audit/access-log row count grew).
 */
import type { ResultsRecorder, StackContext } from '../../../foundation/index.js';
import { findCanaries } from '../canary.js';
import { judge, ruleKindFor, type Audience } from '../rules.js';
import { staffPrincipal, type SeedResult } from '../seed.js';

import { EXPORT_ROUTE, getRaw, type ApiWalkResult, type WalkPrincipal } from './api.js';
import { auditRowCounts } from './db.js';

export interface ReportExport {
  reportKey: string;
  format: string;
  principal: string;
  status: number;
  fields: string[];
  violations: string[];
  auditDelta: number;
  detail?: string;
}

interface CatalogueEntry {
  reportKey: string;
  format: string[];
  filters?: Array<{ key: string; required?: boolean }>;
}

async function req(
  ctx: StackContext,
  wp: { principal: WalkPrincipal['principal'] },
  method: string,
  path: string,
  body?: unknown,
) {
  try {
    return await ctx
      .api()
      .as(wp.principal)
      .request(method, path, body === undefined ? {} : { body });
  } catch (err) {
    return {
      status: 0,
      headers: {},
      text: err instanceof Error ? err.message : String(err),
      ms: 0,
    };
  }
}

const sumCounts = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);

/** Generates one report as one principal and downloads its artifact. */
async function generateAndDownload(
  ctx: StackContext,
  wp: WalkPrincipal,
  entry: CatalogueEntry,
  format: string,
  seed: SeedResult,
): Promise<ReportExport> {
  const filters: Record<string, string> = {};
  for (const f of entry.filters ?? [])
    if (f.required && f.key === 'academicPeriodId') {
      const id = ctx.fixtures.ids['academic_periods']?.['S']?.[0];
      if (id) filters[f.key] = id;
    }
  const before = sumCounts(await auditRowCounts(ctx));
  const g = await req(ctx, wp, 'POST', '/api/v1/reports/generate', {
    reportKey: entry.reportKey,
    format,
    ...(Object.keys(filters).length ? { filters } : {}),
  });
  const base = { reportKey: entry.reportKey, format, principal: wp.key, status: g.status };
  if (g.status < 200 || g.status >= 300) {
    return { ...base, fields: [], violations: [], auditDelta: 0, detail: g.text.slice(0, 200) };
  }
  const run = JSON.parse(g.text) as Record<string, unknown>;
  // catalogue-service.ts toInsightsRun: { artifactId, downloadUrl, ... }.
  const artifactId = typeof run['artifactId'] === 'string' ? run['artifactId'] : '';
  const downloadUrl = typeof run['downloadUrl'] === 'string' ? run['downloadUrl'] : '';
  let text = g.text;
  const path = /^(\/api\/|https?:)/.test(downloadUrl)
    ? downloadUrl
    : artifactId
      ? `/api/v1/reports/artifacts/${artifactId}/download`
      : '';
  if (path) {
    const d = await getRaw(ctx, wp.principal, path);
    text += `\n${d.text}`;
  }
  const fields = findCanaries(text, seed.canaries);
  const after = sumCounts(await auditRowCounts(ctx));
  return {
    ...base,
    fields,
    violations: judge(wp.audience, fields)
      .filter((v) => v.violation)
      .map((v) => v.field),
    auditDelta: after - before,
  };
}

export async function runReportExports(
  ctx: StackContext,
  seed: SeedResult,
  principals: readonly WalkPrincipal[],
  recorder: ResultsRecorder,
): Promise<ReportExport[]> {
  const admin: WalkPrincipal = {
    key: 'admin',
    audience: { role: 'admin', link: 'staff' } as Audience,
    principal: staffPrincipal(ctx, 'admin'),
  };
  const cat = await req(ctx, admin, 'GET', '/api/v1/reports/catalogue');
  const entries = (
    (cat.status === 200 ? JSON.parse(cat.text) : { data: [] }) as { data: CatalogueEntry[] }
  ).data;
  recorder.coverage('report catalogue entries', entries.length, entries.length);
  const out: ReportExport[] = [];
  for (const e of entries) {
    for (const format of e.format) out.push(await generateAndDownload(ctx, admin, e, format, seed));
  }
  // Entitlement × content: every principal tries the CSV of every report.
  for (const wp of principals) {
    if (wp.key === 'admin') continue;
    for (const e of entries) {
      if (!e.format.includes('CSV')) continue;
      out.push(await generateAndDownload(ctx, wp, e, 'CSV', seed));
    }
  }
  return out;
}

export interface ExportAuditCheck {
  routeKey: string;
  fields: string[];
  auditDelta: number;
}

/** Export routes of the walk that returned identifiers/health to admin: does a fresh read leave an audit row? */
export async function exportAuditChecks(
  ctx: StackContext,
  walk: ApiWalkResult,
  seed: SeedResult,
): Promise<ExportAuditCheck[]> {
  const sensitive = new Set([
    'student-national-id',
    'health',
    'counselling-notes',
    'staff-identity',
  ]);
  const out: ExportAuditCheck[] = [];
  const admin = staffPrincipal(ctx, 'admin');
  const health = staffPrincipal(ctx, 'health_admin');
  for (const probe of walk.probes) {
    if (!EXPORT_ROUTE.test(probe.route.path)) continue;
    const obs = walk.observations.filter(
      (o) => o.routeKey === probe.routeKey && o.fields.some((f) => sensitive.has(ruleKindFor(f))),
    );
    if (obs.length === 0) continue;
    const who = probe.route.path.includes('/health/') ? health : admin;
    const before = sumCounts(await auditRowCounts(ctx));
    const r = await getRaw(ctx, who, probe.path, probe.query);
    const after = sumCounts(await auditRowCounts(ctx));
    out.push({
      routeKey: probe.routeKey,
      fields: findCanaries(r.text, seed.canaries).filter((f) => sensitive.has(ruleKindFor(f))),
      auditDelta: after - before,
    });
  }
  return out;
}
