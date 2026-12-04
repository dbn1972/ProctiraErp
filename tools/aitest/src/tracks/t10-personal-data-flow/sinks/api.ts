/**
 * API sink: walks every GET route of the gateway inventory as every
 * catalogue role of tenant S (plus the canary student's own guardian as a
 * positive control) and records which canary fields each principal receives.
 * Path ids point at the canary subjects; list routes are first probed with a
 * few query variants by discovery principals to find one that returns the
 * canary rows, then every principal uses that variant.
 *
 * Each (route, field) that any principal received is one case
 * `pii:api:<GET path>:<field>`: it fails when a principal received a field
 * the rule table (rules.ts) denies it.
 */
import {
  candidateTables,
  fetchApiInventory,
  listCatalogueRoles,
  resolveRoutePath,
  type ApiRoute,
  type Principal,
  type StackContext,
} from '../../../foundation/index.js';
import { findCanaries } from '../canary.js';
import { judge, PORTAL_ROLE_IDS, type Audience } from '../rules.js';
import type { SeedResult } from '../seed.js';

import { exportText } from './scan.js';

export interface WalkPrincipal {
  key: string;
  audience: Audience;
  principal: Principal;
}

export interface RouteProbe {
  route: ApiRoute;
  routeKey: string;
  path: string;
  query?: Record<string, string>;
  unresolved: string[];
}

export interface ApiObservation {
  routeKey: string;
  principal: string;
  status: number;
  fields: string[];
  contentType: string;
}

export interface ApiWalkResult {
  probes: RouteProbe[];
  observations: ApiObservation[];
  principals: WalkPrincipal[];
  errors: number;
  skippedUnresolved: string[];
}

/** Routes never walked: docs/metrics/streams and auth flows that redirect or mint sessions. */
const SKIP_ROUTE =
  /^\/(docs|metrics|health$|ready$|live$)|\/(stream|events\/stream|sse|ws|callback|login|logout|authorize|oauth)(\/|$)/;

export const EXPORT_ROUTE =
  /(export|download|csv|xlsx|pdf|print|dsar|report|certificate|transcript|statement|register|udise|payslip|receipt)/i;

export function walkPrincipals(ctx: StackContext, seed: SeedResult): WalkPrincipal[] {
  const out: WalkPrincipal[] = [];
  for (const r of listCatalogueRoles(ctx.state.repoRoot)) {
    const portal = PORTAL_ROLE_IDS.has(r.roleId);
    const principal = ctx.tokens.principal(r.roleId, 'S', {
      institutions: portal ? 'none' : 'all',
    });
    out.push({
      key: r.roleId,
      audience: { role: r.roleId, link: portal ? 'unlinked-portal' : 'staff' },
      principal,
    });
  }
  if (seed.linkedGuardianSub) {
    for (const role of ['guardian', 'parent']) {
      out.push({
        key: `${role}@linked`,
        audience: { role, link: 'linked-guardian' },
        principal: ctx.tokens.principal(role, 'S', {
          sub: seed.linkedGuardianSub,
          institutions: 'none',
        }),
      });
    }
  }
  return out;
}

function overridesFor(route: ApiRoute, seed: SeedResult): Record<string, string> {
  const segments = route.path.split('/');
  const out: Record<string, string> = {};
  const healthBySegment: Record<string, string | undefined> = {
    allergies: seed.healthIds['allergy'],
    conditions: seed.healthIds['condition'],
    sessions: seed.healthIds['counselling'],
    diagnoses: seed.healthIds['diagnosis'],
  };
  segments.forEach((seg, i) => {
    if (!seg.startsWith(':')) return;
    const name = seg.slice(1);
    const before = segments.slice(0, i);
    const prev = before.filter((s) => s && !s.startsWith(':')).at(-1) ?? '';
    const tables = candidateTables(name, before);
    if (route.path.includes('/health/') && name === 'id' && healthBySegment[prev]) {
      out[name] = healthBySegment[prev] ?? '';
    } else if (
      tables[0] === 'students' ||
      name === 'studentId' ||
      name === 'childId' ||
      name === 'subjectId'
    ) {
      if (seed.studentId) out[name] = seed.studentId;
    } else if (
      tables[0] === 'staff' ||
      name === 'staffId' ||
      name === 'teacherId' ||
      name === 'employeeId'
    ) {
      if (seed.staffId) out[name] = seed.staffId;
    }
  });
  return out;
}

async function pool<T>(items: readonly T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const x = items[i++] as T;
        await fn(x);
      }
    }),
  );
}

async function get(
  ctx: StackContext,
  p: Principal,
  path: string,
  query?: Record<string, string>,
): Promise<{ status: number; text: string; contentType: string }> {
  return getRaw(ctx, p, path, query);
}

/**
 * GET with the body read as bytes, so PDF and XLSX exports are decoded
 * (exportText) before the canary search instead of being mangled as UTF-8.
 */
export async function getRaw(
  ctx: StackContext,
  p: Principal,
  path: string,
  query?: Record<string, string>,
  timeoutMs = 30_000,
): Promise<{ status: number; text: string; contentType: string }> {
  try {
    const res = await fetch(ctx.api().url(path, query), {
      headers: { authorization: `Bearer ${ctx.tokens.mint(p)}`, 'x-tenant-id': p.tenantId },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      text: exportText(buf),
      contentType: res.headers.get('content-type') ?? '',
    };
  } catch (err) {
    return { status: 0, text: err instanceof Error ? err.message : String(err), contentType: '' };
  }
}

/** Builds one probe per GET route, choosing the query variant that returns canary rows. */
export async function buildProbes(
  ctx: StackContext,
  seed: SeedResult,
): Promise<{ probes: RouteProbe[]; skippedUnresolved: string[] }> {
  const gateway = ctx.state.urls.gateways[0] ?? '';
  const routes = (
    await fetchApiInventory(gateway, { repoRoot: ctx.state.repoRoot, withStatic: true })
  )
    .filter((r) => r.method === 'GET')
    .filter((r) => !SKIP_ROUTE.test(r.path.replace(/^\/api\/v1/, '')));
  const last = seed.canaries.find((c) => c.field === 'student.lastName')?.value ?? '';
  const variants: Array<Record<string, string> | undefined> = [
    undefined,
    { search: last, pageSize: '100' },
    ...(seed.studentId ? [{ studentId: seed.studentId }] : []),
    ...(seed.staffId ? [{ staffId: seed.staffId }] : []),
  ];
  const discovery = ['admin', 'health_admin', 'super-admin', 'hr_officer'].map((r) =>
    ctx.tokens.principal(r, 'S', { institutions: 'all' }),
  );
  const probes: RouteProbe[] = [];
  const skipped: string[] = [];
  await pool(routes, 8, async (route) => {
    const routeKey = `GET ${route.path}`;
    const { path, unresolved } = resolveRoutePath(
      route,
      ctx.fixtures,
      'S',
      overridesFor(route, seed),
    );
    if (unresolved.length > 0) {
      skipped.push(`${routeKey} (${unresolved.join(',')})`);
      return;
    }
    let chosen: Record<string, string> | undefined;
    // Only parameterless list routes get query variants; path routes already target a canary id.
    const tryVariants = route.params.length === 0 ? variants : [undefined];
    search: for (const q of tryVariants) {
      for (const p of discovery) {
        const r = await get(ctx, p, path, q);
        if (r.status >= 200 && r.status < 300 && findCanaries(r.text, seed.canaries).length > 0) {
          chosen = q;
          break search;
        }
      }
    }
    probes.push({ route, routeKey, path, ...(chosen ? { query: chosen } : {}), unresolved });
  });
  probes.sort((a, b) => a.routeKey.localeCompare(b.routeKey));
  return { probes, skippedUnresolved: skipped.sort() };
}

export async function walkApi(ctx: StackContext, seed: SeedResult): Promise<ApiWalkResult> {
  const { probes, skippedUnresolved } = await buildProbes(ctx, seed);
  const principals = walkPrincipals(ctx, seed);
  const tasks = probes.flatMap((probe) => principals.map((wp) => ({ probe, wp })));
  const observations: ApiObservation[] = [];
  let errors = 0;
  await pool(tasks, 8, async ({ probe, wp }) => {
    const r = await get(ctx, wp.principal, probe.path, probe.query);
    if (r.status === 0) errors++;
    const ok = r.status >= 200 && r.status < 300;
    observations.push({
      routeKey: probe.routeKey,
      principal: wp.key,
      status: r.status,
      fields: ok ? findCanaries(r.text, seed.canaries) : [],
      contentType: r.contentType,
    });
  });
  return { probes, observations, principals, errors, skippedUnresolved };
}

export interface RouteFieldCase {
  caseId: string;
  routeKey: string;
  field: string;
  receivedBy: string[];
  violators: string[];
  ruleKind: string;
}

/** Aggregates observations into one case per (route, field). */
export function routeFieldCases(walk: ApiWalkResult): RouteFieldCase[] {
  const audience = new Map(walk.principals.map((p) => [p.key, p.audience]));
  const map = new Map<string, RouteFieldCase>();
  for (const o of walk.observations) {
    const a = audience.get(o.principal);
    if (!a || o.fields.length === 0) continue;
    for (const v of judge(a, o.fields)) {
      const caseId = `pii:api:${o.routeKey}:${v.field}`;
      const c = map.get(caseId) ?? {
        caseId,
        routeKey: o.routeKey,
        field: v.field,
        receivedBy: [],
        violators: [],
        ruleKind: v.kind,
      };
      c.receivedBy.push(o.principal);
      if (v.violation) c.violators.push(o.principal);
      map.set(caseId, c);
    }
  }
  return [...map.values()]
    .map((c) => ({ ...c, receivedBy: c.receivedBy.sort(), violators: c.violators.sort() }))
    .sort((a, b) => a.caseId.localeCompare(b.caseId));
}

/** role × field → routes that returned the field (exposure-matrix.csv). */
export function exposureMatrix(walk: ApiWalkResult): Array<{
  principal: string;
  field: string;
  routes: string[];
  allowed: boolean;
}> {
  const audience = new Map(walk.principals.map((p) => [p.key, p.audience]));
  const m = new Map<
    string,
    { principal: string; field: string; routes: Set<string>; allowed: boolean }
  >();
  for (const o of walk.observations) {
    const a = audience.get(o.principal);
    if (!a) continue;
    for (const v of judge(a, o.fields)) {
      const k = `${o.principal}|${v.field}`;
      const e = m.get(k) ?? {
        principal: o.principal,
        field: v.field,
        routes: new Set(),
        allowed: v.allowed,
      };
      e.routes.add(o.routeKey);
      m.set(k, e);
    }
  }
  return [...m.values()]
    .map((e) => ({ ...e, routes: [...e.routes].sort() }))
    .sort((a, b) => a.principal.localeCompare(b.principal) || a.field.localeCompare(b.field));
}
