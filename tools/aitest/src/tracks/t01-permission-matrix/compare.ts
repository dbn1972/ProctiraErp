/**
 * Joins the four sources per (role, target) and turns every disagreement into
 * a mismatch row, a grouped finding and a case outcome:
 *   code     — gateway RBAC registry model and web route-guard model
 *   gateway  — observed API responses
 *   web      — observed page outcomes
 *   manual   — Appendix B role matrix
 * No source is assumed right. A group is `security` only when the observed
 * result is more permissive than every source that has an opinion; every
 * other disagreement is `other` (doc or code drift).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  csvCell,
  PORTAL_ROLES,
  type Finding,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';

import { apiCaseId, type ApiObservation } from './api-matrix.js';
import {
  apiVerdict,
  effectiveRead,
  webVerdict,
  type EffectiveRead,
  type WebObserved,
} from './classify.js';
import type { GatewayModel } from './expected/gateway-model.js';
import { indexManualErrata, type ManualErrata } from './expected/manual-errata.js';
import { type ManualCell, type ManualMatrix } from './expected/manual-matrix.js';
import type { WebExpect } from './expected/web-guard-model.js';
import type { WebGuardMatrix } from './expected/web-guards.js';
import type { MatrixPrincipal } from './principals.js';
import { webCaseId, type WebObservation } from './web-matrix.js';

export interface ModuleRoutes {
  modules: Record<
    string,
    {
      screens: Array<{ route: string; part?: string }>;
      apiReads: string[];
      apiWrites: Array<{ method: string; path: string }>;
    }
  >;
}

export type MismatchKind =
  | 'gateway-vs-registry'
  | 'web-vs-guard'
  | 'web-error'
  | 'manual-vs-web'
  | 'manual-vs-api-read'
  | 'manual-vs-gateway-write'
  | 'web-open-api-denied'
  | 'registry-list-without-read'
  | 'manual-role-not-in-catalogue'
  | 'registry-allows-package-denies';

/** Informational rows: listed in mismatches.csv, no finding, no failing case. */
export const INFO_KINDS: ReadonlySet<MismatchKind> = new Set(['registry-allows-package-denies']);

export interface MismatchRow {
  kind: MismatchKind;
  direction: string;
  principal: string;
  role: string;
  module: string;
  target: string;
  manual: string;
  registry: string;
  webGuard: string;
  apiObserved: string;
  webObserved: string;
  detail: string;
  caseId: string;
}

const MISMATCH_COLUMNS: Array<keyof MismatchRow> = [
  'kind',
  'direction',
  'principal',
  'role',
  'module',
  'target',
  'manual',
  'registry',
  'webGuard',
  'apiObserved',
  'webObserved',
  'detail',
  'caseId',
];

export function mismatchesCsv(rows: readonly MismatchRow[]): string {
  const lines = rows.map((r) => MISMATCH_COLUMNS.map((c) => csvCell(String(r[c] ?? ''))).join(','));
  return `${[MISMATCH_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

/** Manual cell → the web outcome it promises. */
export function manualWebExpect(cell: ManualCell): WebObserved {
  if (cell === 'Y' || cell === 'R') return 'open';
  if (cell === 'P') return 'portal-P';
  if (cell === 'S') return 'portal-S';
  return 'denied';
}

export interface CompareInput {
  principals: readonly MatrixPrincipal[];
  /** Role ids of listCatalogueRoles (a filtered run may not have a principal for each). */
  catalogueRoleIds: ReadonlySet<string>;
  /** API inventory (for the module write check). */
  routes: ReadonlyArray<{ method: string; path: string }>;
  model: GatewayModel;
  webGuards: WebGuardMatrix;
  api: readonly ApiObservation[];
  web: readonly WebObservation[];
  manual: ManualMatrix;
  moduleRoutes: ModuleRoutes;
  /** Manual errata (expected/manual-errata.json) applied on top of `manual`. */
  errata?: ManualErrata;
}

export interface CompareOutput {
  rows: MismatchRow[];
  findings: Finding[];
  caseFindings: Map<string, string>;
}

interface Group {
  key: string;
  kind: MismatchKind;
  direction: string;
  module: string;
  rows: MismatchRow[];
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/**
 * Groups that describe the same defect as an existing PRC row of
 * docs/audits/remediation/CANONICAL_LEDGER.csv (key: kind|direction|module).
 */
export const PRC_MATCHES: Readonly<Record<string, string>> = {
  // UI role checks name health_officer, which the realm/catalogue never defines.
  'manual-role-not-in-catalogue|missing-role|role catalogue': 'PRC-M015',
};

/** Manual modules whose writes are the user's own settings (preferences, read marks, devices). */
const SELF_SERVICE_MODULES: ReadonlySet<string> = new Set(['Notifications and Help']);

function groupSeverity(g: Group, security: boolean): Finding['severity'] {
  if (security) return /health|student|staff/i.test(g.module) ? 'high' : 'medium';
  switch (g.kind) {
    case 'gateway-vs-registry':
      return g.direction === 'gateway-refuses-platform-operator' ? 'medium' : 'low';
    case 'manual-vs-api-read':
      return g.direction.startsWith('api-serves') ? 'medium' : 'low';
    case 'web-vs-guard':
      return g.direction === 'web-denies-guard-opens' ? 'medium' : 'low';
    case 'web-open-api-denied':
      return 'medium';
    case 'manual-vs-gateway-write':
      // Self-service modules: every role is meant to change its own settings there.
      return SELF_SERVICE_MODULES.has(g.module) && g.direction === 'gateway-readonly-manual-writes'
        ? 'medium'
        : 'low';
    default:
      return 'low';
  }
}

function isSecurity(g: Group): boolean {
  if (g.direction === 'gateway-allows-registry-denies') return true;
  if (g.direction === 'web-opens-guard-denies') {
    // More permissive than every source: the manual must not say the role opens it.
    return g.rows.some((r) => r.manual === '' || r.manual === '-');
  }
  return false;
}

const uniq = <T>(xs: Iterable<T>): T[] => [...new Set(xs)];

function describe(g: Group): { title: string; expected: string; actual: string } {
  const roles = uniq(g.rows.map((r) => r.principal)).sort();
  const targets = uniq(g.rows.map((r) => r.target)).sort();
  const who =
    roles.length > 6
      ? `${roles.slice(0, 6).join(', ')} and ${roles.length - 6} more`
      : roles.join(', ');
  const what =
    targets.length > 4
      ? `${targets.slice(0, 4).join(', ')} and ${targets.length - 4} more`
      : targets.join(', ');
  const first = g.rows[0] as MismatchRow;
  switch (g.direction) {
    case 'gateway-allows-registry-denies':
      return {
        title: `Gateway lets ${who} through on ${g.module} routes the RBAC registry denies`,
        expected: 'gateway RBAC deny (403 FORBIDDEN from the RBAC hook)',
        actual: `request passed the gateway on ${what}`,
      };
    case 'gateway-refuses-platform-operator':
      return {
        title: `Platform-tenant operator token gets 401 on gateway platform routes (${who})`,
        expected: 'platform_admin passes the gateway on platform control-plane routes',
        actual: `401 ${uniq(g.rows.map((r) => r.apiObserved)).join('/')} on ${what}`,
      };
    case 'gateway-denies-registry-allows':
      return {
        title: `Gateway RBAC denies ${who} on ${g.module} routes the registry grants`,
        expected: 'passes the gateway RBAC hook',
        actual: `403 from the RBAC hook on ${what}`,
      };
    case 'web-opens-guard-denies':
      return {
        title: `Web renders ${g.module} pages for ${who} although the route guard denies them`,
        expected: 'Access denied (layout/page guard)',
        actual: `page opened: ${what}`,
      };
    case 'web-error':
      return {
        title: `Web ${g.module} pages fail to render for ${who}`,
        expected: 'page opens or shows Access denied',
        actual: `${uniq(g.rows.map((r) => r.webObserved)).join('/')} on ${what}`,
      };
    case 'web-open-api-denied':
      return {
        title: `${g.module} screens open for ${who} but the gateway refuses their data`,
        expected: 'screen and API agree (both open or both denied)',
        actual: `screen opens, API read denied (${uniq(g.rows.map((r) => r.apiObserved)).join('/')})`,
      };
    case 'missing-role':
      return {
        title: `Manual Appendix B names roles the role catalogue does not have: ${who}`,
        expected: 'every manual role exists in DEFAULT_ROLES / the realm',
        actual: 'role id missing from the catalogue',
      };
    case 'list-only':
      return {
        title: `Registry grants 'list' without 'read' on ${g.module}; the gateway checks 'read' for every GET`,
        expected: 'list grants usable at the gateway',
        actual: `${who} hold list only`,
      };
    default:
      if (g.kind === 'manual-vs-web') {
        return {
          title: `Manual and web disagree for ${g.module}: ${g.direction} (${who})`,
          expected: `manual: ${uniq(g.rows.map((r) => r.manual)).join('/')}`,
          actual: `web: ${uniq(g.rows.map((r) => r.webObserved)).join('/')} on ${what}`,
        };
      }
      if (g.kind === 'manual-vs-api-read') {
        return {
          title: `Manual and API disagree for ${g.module} reads: ${g.direction} (${who})`,
          expected: `manual: ${uniq(g.rows.map((r) => r.manual)).join('/')}`,
          actual: `API: ${uniq(g.rows.map((r) => r.apiObserved)).join('/')} on ${what}`,
        };
      }
      if (g.kind === 'manual-vs-gateway-write') {
        return {
          title: `Manual and gateway disagree on ${g.module} writes: ${g.direction} (${who})`,
          expected: `manual: ${uniq(g.rows.map((r) => r.manual)).join('/')}`,
          actual: `gateway write ${uniq(g.rows.map((r) => r.registry)).join('/')} on ${what}`,
        };
      }
      return {
        title: `${g.kind} ${g.direction} for ${g.module} (${who})`,
        expected: first.webGuard || first.registry,
        actual: first.webObserved || first.apiObserved,
      };
  }
}

/** The tenant-scoped audit-log API (`@proctira/backend-audit`), reads and writes. */
const TENANT_AUDIT_LOG_API = /^\/api\/v1\/audit-logs(\/|$)/;

function moduleOfApi(model: GatewayModel, path: string): string {
  return model.resourceFor(path) ?? path.split('/')[3] ?? 'api';
}

function moduleOfWeb(route: string): string {
  return route.split('/')[1] || 'dashboard';
}

export function compareAll(
  input: CompareInput,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): CompareOutput {
  const { principals, model, webGuards, api, web, manual, moduleRoutes, catalogueRoleIds, routes } =
    input;
  const byKey = new Map(principals.map((p) => [p.key, p]));
  const errata = indexManualErrata(input.errata);
  const rows: MismatchRow[] = [];
  const caseRows = new Map<string, MismatchRow[]>();
  const addRow = (r: MismatchRow) => {
    rows.push(r);
    if (!INFO_KINDS.has(r.kind)) {
      const list = caseRows.get(r.caseId) ?? [];
      list.push(r);
      caseRows.set(r.caseId, list);
    }
  };
  const routeModule = new Map<string, { module: string; part?: string }>();
  for (const [module, m] of Object.entries(moduleRoutes.modules)) {
    for (const s of m.screens)
      routeModule.set(s.route, { module, ...(s.part ? { part: s.part } : {}) });
  }
  const manualFor = (roleId: string, route: string): string => {
    const m = routeModule.get(route);
    if (!m) return '';
    return errata.cellFor(manual, roleId, m.module, m.part, route)?.value ?? '';
  };
  const blank = {
    manual: '',
    registry: '',
    webGuard: '',
    apiObserved: '',
    webObserved: '',
    detail: '',
  };

  // 1. Gateway layer: observed vs registry model.
  const apiCases: Array<{
    caseId: string;
    passed: boolean | 'skip';
    reason?: string;
    detail?: string;
  }> = [];
  for (const o of api) {
    const p = byKey.get(o.principal);
    const caseId = apiCaseId(o.principal, o);
    let v = apiVerdict(o.expected, o);
    // The platform operator (tenant claim `platform`) is refused at tenant resolution on
    // tenant routes by design. The tenant audit-log API binds every row to the caller's
    // tenant (PRC-L280), so that refusal is the intended answer there and passes. Every
    // other `platform`-resource route must accept the operator (AIT-T01-001): a 401 there
    // fails, from tenant resolution or from a handler that needs a tenant.
    const platformOperator = p?.tenant === 'platform';
    const tenantAuditLogApi = platformOperator && TENANT_AUDIT_LOG_API.test(o.path);
    const platformRefused =
      platformOperator &&
      o.observed === 'unauthenticated' &&
      (tenantAuditLogApi || o.expected.resource === 'platform');
    if (platformRefused) {
      v = { passed: tenantAuditLogApi && o.code === 'TENANT_RESOLUTION_FAILED' };
    }
    const detail = `${o.method} ${o.url} -> ${o.status} ${o.observed}${o.code ? ` ${o.code}` : ''}; model ${o.expected.verdict} (${o.expected.rule}${o.expected.resource ? ` ${o.expected.resource}:${o.expected.action ?? ''}` : ''})`;
    apiCases.push({ caseId, passed: v.passed, ...(v.reason ? { reason: v.reason } : {}), detail });
    const role = p?.roleIds.join('+') ?? o.principal;
    if (v.passed === false) {
      addRow({
        ...blank,
        kind: 'gateway-vs-registry',
        direction: platformRefused
          ? 'gateway-refuses-platform-operator'
          : o.expected.verdict === 'deny'
            ? 'gateway-allows-registry-denies'
            : 'gateway-denies-registry-allows',
        principal: o.principal,
        role,
        module: platformRefused ? 'platform' : moduleOfApi(model, o.path),
        target: `${o.method} ${o.path}`,
        registry: `${o.expected.verdict} (${o.expected.rule})`,
        apiObserved: `${o.status} ${o.observed}`,
        detail,
        caseId,
      });
    } else if (
      o.method === 'GET' &&
      o.expected.verdict === 'allow' &&
      o.observed === 'package-deny'
    ) {
      addRow({
        ...blank,
        kind: 'registry-allows-package-denies',
        direction: 'package-denies',
        principal: o.principal,
        role,
        module: moduleOfApi(model, o.path),
        target: `${o.method} ${o.path}`,
        registry: `allow (${o.expected.rule})`,
        apiObserved: `${o.status} ${o.observed}`,
        detail: o.message ?? '',
        caseId,
      });
    }
  }

  // 2. Web layer: observed vs guard model.
  const webCases: Array<{
    caseId: string;
    passed: boolean | 'skip';
    reason?: string;
    detail?: string;
  }> = [];
  const webByKey = new Map<string, WebObservation>();
  for (const o of web) {
    webByKey.set(`${o.principal} ${o.route}`, o);
    const p = byKey.get(o.principal);
    const role = p?.roleIds.join('+') ?? o.principal;
    const exp = webGuards.decisions[o.principal]?.[o.route];
    const caseId = webCaseId(o.principal, o.route);
    if (!exp) {
      webCases.push({ caseId, passed: 'skip', reason: 'no guard model decision' });
      continue;
    }
    const v = webVerdict(exp.expect, o.observed);
    const detail = `${o.url} -> ${o.status} ${o.observed}${o.via.length ? ` via ${o.via.join(' > ')}` : ''}; guard ${exp.expect} (${exp.by})`;
    webCases.push({ caseId, passed: v.passed, ...(v.reason ? { reason: v.reason } : {}), detail });
    const common = {
      ...blank,
      principal: o.principal,
      role,
      module: moduleOfWeb(o.route),
      target: o.route,
      manual: p ? manualFor(p.roleIds[0] ?? '', o.route) : '',
      webGuard: `${exp.expect} (${exp.by})`,
      webObserved: o.observed,
      detail,
      caseId,
    };
    if (v.passed === false) {
      addRow({
        ...common,
        kind: 'web-vs-guard',
        direction:
          exp.expect === 'denied' && o.observed === 'open'
            ? 'web-opens-guard-denies'
            : exp.expect === 'open' && o.observed === 'denied'
              ? 'web-denies-guard-opens'
              : `web-${o.observed}-guard-${exp.expect}`,
      });
    } else if (v.passed === 'skip' && (o.observed === 'error' || o.observed === 'not-found')) {
      addRow({ ...common, kind: 'web-error', direction: 'web-error', caseId: `${caseId}#render` });
    }
  }

  // 3. Registry static check: 'list' grants the gateway never evaluates.
  const staticCases: Array<{ caseId: string; passed: boolean; detail?: string }> = [];
  for (const roleId of model.registryRoleIds().sort()) {
    const grants = model.grants(roleId);
    for (const res of uniq(
      grants.filter((g) => g.action === 'list').map((g) => g.resource),
    ).sort()) {
      const caseId = `registry:${roleId}:${res}:list-implies-read`;
      const ok = model.roleHas(roleId, res, 'read');
      staticCases.push({
        caseId,
        passed: ok,
        detail: `${roleId} holds ${res}:list${ok ? ' and read' : ' only'}`,
      });
      if (!ok) {
        addRow({
          ...blank,
          kind: 'registry-list-without-read',
          direction: 'list-only',
          principal: roleId,
          role: roleId,
          module: res,
          target: `${res}:list`,
          registry: 'list without read',
          detail: 'gateway actionForMethod maps every GET to read',
          caseId,
        });
      }
    }
  }

  // 4. Manual comparison per (role, module).
  const apiIndex = new Map<string, ApiObservation>();
  for (const o of api) apiIndex.set(`${o.principal} ${o.method} ${o.path}`, o);
  const manualCases: Array<{
    caseId: string;
    passed: boolean | 'skip';
    reason?: string;
    detail?: string;
  }> = [];
  const manualRoles = uniq([
    ...manual.columns.map((c) => c.roleId),
    ...manual.otherRoles.flatMap((o) => o.roleIds),
  ]);
  for (const roleId of manualRoles) {
    const p = byKey.get(roleId);
    const roleCase = `manual-role:${roleId}`;
    const inCatalogue = catalogueRoleIds.has(roleId);
    const roleErratum = inCatalogue ? undefined : errata.roleErratum(roleId);
    if (roleErratum) {
      manualCases.push({
        caseId: roleCase,
        passed: true,
        detail: `not in the catalogue; manual erratum ${roleErratum.findings.join(',')} (${roleErratum.source})`,
      });
      continue;
    }
    if (!inCatalogue) {
      addRow({
        ...blank,
        kind: 'manual-role-not-in-catalogue',
        direction: 'missing-role',
        principal: roleId,
        role: roleId,
        module: 'role catalogue',
        target: roleId,
        manual: 'listed in Appendix B',
        registry: model.registryRoleIds().includes(roleId)
          ? 'in gateway registry'
          : 'not in gateway registry',
        detail: 'listCatalogueRoles (DEFAULT_ROLES, realm roles, UAT users) has no such role id',
        caseId: roleCase,
      });
    }
    manualCases.push({ caseId: roleCase, passed: inCatalogue });
    if (inCatalogue && !p) continue; // filtered run (AITEST_T01_ROLES)
    for (const module of manual.modules) {
      const mr = moduleRoutes.modules[module];
      const cellAny = errata.cellFor(manual, roleId, module);
      if (!cellAny || !p) continue;
      // One case per check, so each failing assertion maps to exactly one finding.
      const ids = {
        web: `manual-web:${roleId}:${module}`,
        api: `manual-api:${roleId}:${module}`,
        screen: `screen-data:${roleId}:${module}`,
        write: `manual-write:${roleId}:${module}`,
      };
      if (!mr) {
        manualCases.push({
          caseId: ids.web,
          passed: 'skip',
          reason: 'module has no module-routes.json entry',
        });
        continue;
      }
      const check = (caseId: string, rowsBefore: number) => {
        const failed = (caseRows.get(caseId) ?? []).length > rowsBefore;
        manualCases.push({ caseId, passed: !failed });
      };
      const count = (caseId: string) => (caseRows.get(caseId) ?? []).length;
      const base = { ...blank, principal: p.key, role: roleId, module };

      // 4a. Manual vs observed web, per screen of the module.
      let screens = 0;
      const webBefore = count(ids.web);
      for (const s of mr.screens) {
        const cell = errata.cellFor(manual, roleId, module, s.part, s.route);
        if (!cell) continue;
        const o = webByKey.get(`${p.key} ${s.route}`);
        if (!o || o.observed === 'unreachable') continue;
        screens++;
        const want = manualWebExpect(cell.value);
        const got = o.observed === 'redirect' ? 'open' : o.observed;
        const exp = webGuards.decisions[p.key]?.[s.route];
        if (got !== want) {
          addRow({
            ...base,
            caseId: ids.web,
            kind: 'manual-vs-web',
            direction:
              got === 'open' && want === 'denied'
                ? 'web-opens-manual-denies'
                : got === 'denied' && want === 'open'
                  ? 'web-denies-manual-opens'
                  : `web-${got}-manual-${want}`,
            target: s.route,
            manual: `${cell.value}${cell.notes.length ? ` (note ${cell.notes.join(',')})` : ''}${cell.implied ? ' implied' : ''}`,
            webGuard: exp ? `${exp.expect} (${exp.by})` : '',
            webObserved: o.observed,
            detail: `${o.url} -> ${o.status} ${o.observed}`,
          });
        }
      }
      if (screens > 0) check(ids.web, webBefore);

      const cell = cellAny.value;
      // 4b. API reads: staff roles only. Portal roles read staff APIs scoped to their
      // own children/records (t02 and t10 test that scope), so a staff-module "–" in
      // the manual says nothing about those reads.
      if ((cell === 'Y' || cell === 'R' || cell === '-') && !PORTAL_ROLES.has(roleId)) {
        const knownAll: Array<{ path: string; eff: EffectiveRead; o: ApiObservation }> = [];
        for (const path of mr.apiReads) {
          const o = apiIndex.get(`${p.key} GET ${path}`);
          if (!o) continue;
          const eff = effectiveRead(o.status, o);
          if (eff !== 'unknown') knownAll.push({ path, eff, o });
        }
        // Documented reads that are not module access (manual-errata.json api-read)
        // do not count for the manual's module cell.
        const known = knownAll.filter((r) => !errata.isDocumentedRead(roleId, module, r.path));
        if (knownAll.length > 0) {
          if (known.length > 0) {
            const apiBefore = count(ids.api);
            const anyAllow = known.some((r) => r.eff === 'allow');
            if (anyAllow !== (cell !== '-')) {
              for (const r of anyAllow ? known.filter((x) => x.eff === 'allow') : known) {
                addRow({
                  ...base,
                  caseId: ids.api,
                  kind: 'manual-vs-api-read',
                  direction: anyAllow ? 'api-serves-manual-denies' : 'api-refuses-manual-opens',
                  target: `GET ${r.path}`,
                  manual: cell,
                  registry: `${r.o.expected.verdict} (${r.o.expected.rule})`,
                  apiObserved: `${r.o.status} ${r.o.observed}`,
                  detail: r.o.message ?? '',
                });
              }
            }
            check(ids.api, apiBefore);
          } else {
            manualCases.push({
              caseId: ids.api,
              passed: true,
              detail: 'every module read is a documented non-module read (manual-errata.json)',
            });
          }
          // 4c. Screens that open while every read behind them is refused.
          const anyAllowAll = knownAll.some((r) => r.eff === 'allow');
          const opened = mr.screens.filter(
            (s) => webByKey.get(`${p.key} ${s.route}`)?.observed === 'open',
          );
          if (opened.length > 0) {
            const screenBefore = count(ids.screen);
            if (!anyAllowAll) {
              addRow({
                ...base,
                caseId: ids.screen,
                kind: 'web-open-api-denied',
                direction: 'web-open-api-denied',
                target: opened.map((s) => s.route).join(' '),
                manual: cell,
                apiObserved: knownAll
                  .map((r) => `${r.path} ${r.o.status} ${r.o.observed}`)
                  .join('; '),
                webObserved: 'open',
              });
            }
            check(ids.screen, screenBefore);
          }
        }
        // 4d. Writes decide Y versus R, at the gateway layer (a package's answer to an
        // empty body is not proof): any write on the module's RBAC resources.
        const resources = new Set(
          [...mr.apiReads, ...mr.apiWrites.map((w) => w.path)]
            .map((x) => model.resourceFor(x))
            .filter((x): x is string => Boolean(x)),
        );
        const writeRoutes = [
          ...mr.apiWrites,
          ...routes.filter(
            (r) => r.method !== 'GET' && resources.has(model.resourceFor(r.path) ?? ''),
          ),
        ];
        if ((cell === 'Y' || cell === 'R') && writeRoutes.length > 0) {
          const writeBefore = count(ids.write);
          const allowed = writeRoutes.filter(
            (w) => model.decide(p.roleIds, w.method, w.path).verdict === 'allow',
          );
          const anyWrite = allowed.length > 0;
          if (anyWrite !== (cell === 'Y')) {
            addRow({
              ...base,
              caseId: ids.write,
              kind: 'manual-vs-gateway-write',
              direction: anyWrite
                ? 'gateway-writes-manual-readonly'
                : 'gateway-readonly-manual-writes',
              target: anyWrite
                ? uniq(allowed.map((w) => `${w.method} ${w.path}`))
                    .slice(0, 8)
                    .join(' ')
                : `${writeRoutes.length} write routes on ${[...resources].join('/')}`,
              manual: cell,
              registry: anyWrite
                ? `allow on ${allowed.length} write routes`
                : 'deny on every write route',
            });
          }
          check(ids.write, writeBefore);
        }
      }
    }
  }

  // Findings: one per (kind, direction, module) group, in a stable order.
  const groups = new Map<string, Group>();
  for (const r of rows) {
    if (INFO_KINDS.has(r.kind)) continue;
    const key = `${r.kind}|${r.direction}|${r.module}`;
    const g = groups.get(key) ?? {
      key,
      kind: r.kind,
      direction: r.direction,
      module: r.module,
      rows: [],
    };
    g.rows.push(r);
    groups.set(key, g);
  }
  const ordered = [...groups.values()]
    .map((g) => {
      const security = isSecurity(g);
      return { g, security, severity: groupSeverity(g, security) };
    })
    .sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        Number(b.security) - Number(a.security) ||
        a.g.key.localeCompare(b.g.key),
    );
  const caseFindings = new Map<string, string>();
  const out: Finding[] = [];
  for (const { g, security, severity } of ordered) {
    const d = describe(g);
    const cases = uniq(g.rows.map((r) => r.caseId));
    const f = findings.add({
      severity,
      category: security ? 'security' : 'other',
      module: g.module,
      title: d.title,
      evidence:
        `mismatches.csv kind=${g.kind} direction=${g.direction} module=${g.module} (${g.rows.length} rows, ${cases.length} cases); e.g. ${g.rows[0]?.detail ?? ''}`.slice(
          0,
          900,
        ),
      expected: d.expected,
      actual: d.actual,
      patch: '',
      prc_match: PRC_MATCHES[g.key] ?? '',
    });
    f.patch = `patches/${f.id}.patch`;
    out.push(f);
    for (const c of cases) if (!caseFindings.has(c)) caseFindings.set(c, f.id);
  }

  // Record cases (pending-fixes.json turns known failures into pending-fix).
  for (const c of [...apiCases, ...webCases, ...staticCases, ...manualCases]) {
    recorder.record(c.caseId, c.passed, {
      ...('reason' in c && c.reason ? { reason: c.reason } : {}),
      ...(c.detail ? { detail: c.detail.slice(0, 400) } : {}),
    });
  }
  return { rows, findings: out, caseFindings };
}

export function writeMismatches(outDir: string, rows: readonly MismatchRow[]): string {
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, 'mismatches.csv');
  writeFileSync(file, mismatchesCsv(rows));
  return file;
}

/** Proposed pending-fixes.json content for the failing cases (for the coder, not auto-applied). */
export function proposedPendingFixes(
  failing: readonly string[],
  caseFindings: ReadonlyMap<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of [...failing].sort()) {
    const f = caseFindings.get(c);
    if (f) out[c] = f;
  }
  return out;
}

export type { WebExpect };
