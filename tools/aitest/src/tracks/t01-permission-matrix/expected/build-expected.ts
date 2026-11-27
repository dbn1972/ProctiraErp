/**
 * Expected permission matrix as data: one row per (layer, principal, target,
 * action) with the expected verdict and the source that says so.
 *   api    — gateway RBAC model (registry + mutating inventory + platform areas)
 *   web    — web route-guard model (middleware + layout/page guards)
 *   manual — Appendix B cell per (role, module)
 *
 * CLI (needs a running gateway for the route inventory):
 *   pnpm --filter @proctira/aitest exec tsx \
 *     src/tracks/t01-permission-matrix/expected/build-expected.ts --gateway http://127.0.0.1:34010 [--out f.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchApiInventory,
  listCatalogueRoles,
  listWebRoutes,
  principalClaims,
  repoRootFromHere,
  TENANTS,
} from '../../../foundation/index.js';
import { crudAction, type CrudAction } from '../api-matrix.js';
import { buildPrincipals, type MatrixPrincipal } from '../principals.js';

import { loadGatewayModel, type GatewayModel } from './gateway-model.js';
import { manualCellFor, type ManualMatrix } from './manual-matrix.js';
import { evaluateWebGuards } from './web-guards.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export interface ExpectedRow {
  layer: 'api' | 'web' | 'manual';
  principal: string;
  target: string;
  action: CrudAction | 'open';
  expect: string;
  source: string;
}

export interface ExpectedMatrix {
  rows: ExpectedRow[];
  counts: Record<ExpectedRow['layer'], Record<string, number>>;
}

export function apiExpectedRows(
  model: GatewayModel,
  principals: readonly MatrixPrincipal[],
  routes: ReadonlyArray<{ method: string; path: string }>,
): ExpectedRow[] {
  const rows: ExpectedRow[] = [];
  for (const p of principals) {
    for (const r of routes) {
      if (p.readsOnly && r.method !== 'GET') continue;
      const d = model.decide(p.roleIds, r.method, r.path);
      rows.push({
        layer: 'api',
        principal: p.key,
        target: `${r.method} ${r.path}`,
        action: crudAction(r as { method: 'GET'; path: string }),
        expect: d.verdict,
        source: `gateway ${d.rule}${d.resource ? ` ${d.resource}:${d.action ?? ''}` : ''}`,
      });
    }
  }
  return rows;
}

export function manualExpectedRows(
  manual: ManualMatrix,
  principals: readonly MatrixPrincipal[],
): ExpectedRow[] {
  const rows: ExpectedRow[] = [];
  const keys = new Set(principals.map((p) => p.key));
  const roles = new Set([
    ...manual.columns.map((c) => c.roleId),
    ...manual.otherRoles.flatMap((o) => o.roleIds),
  ]);
  for (const roleId of roles) {
    for (const module of manual.modules) {
      const c = manualCellFor(manual, roleId, module);
      if (!c) continue;
      rows.push({
        layer: 'manual',
        principal: keys.has(roleId) ? roleId : `${roleId} (not in catalogue)`,
        target: module,
        action: 'open',
        expect: c.value,
        source: `manual Appendix B${c.notes.length ? ` note ${c.notes.join(',')}` : ''}${c.implied ? ' (implied by Other roles)' : ''}`,
      });
    }
  }
  return rows;
}

export function countRows(rows: readonly ExpectedRow[]): ExpectedMatrix['counts'] {
  const counts: ExpectedMatrix['counts'] = { api: {}, web: {}, manual: {} };
  for (const r of rows) counts[r.layer][r.expect] = (counts[r.layer][r.expect] ?? 0) + 1;
  return counts;
}

export async function buildExpectedMatrix(o: {
  repoRoot?: string;
  gatewayUrl: string;
  manual?: ManualMatrix;
}): Promise<ExpectedMatrix> {
  const repoRoot = o.repoRoot ?? repoRootFromHere();
  const model = await loadGatewayModel(repoRoot);
  const routes = (await fetchApiInventory(o.gatewayUrl, { repoRoot })).filter(
    (r) => !r.path.startsWith('/api/v1/auth') && !r.path.startsWith('/auth/'),
  );
  const { principals } = buildPrincipals(listCatalogueRoles(repoRoot));
  const rows = apiExpectedRows(model, principals, routes);
  const webPrincipals = principals.filter((p) => !p.readsOnly);
  const pages = listWebRoutes(['web'], repoRoot).filter((r) => !r.route.includes('%5F%5Ftests'));
  const guards = evaluateWebGuards({
    repoRoot,
    principals: webPrincipals.map((p) => ({
      key: p.key,
      claims: {
        iss: 'proctira-platform',
        aud: 'proctira-api',
        ...principalClaims({
          sub: `aitest-${p.key}`,
          tenantId: p.tenant === 'platform' ? 'platform' : TENANTS[p.tenant].id,
          roles: p.roleIds,
        }),
      },
    })),
    pages: pages.map((r) => ({
      route: r.route,
      file: r.file,
      url: r.route.replace(/\[[^\]]+\]/g, '00000000-0000-4000-8000-0000000000f1'),
    })),
  });
  for (const [key, decisions] of Object.entries(guards.decisions)) {
    for (const [route, d] of Object.entries(decisions)) {
      rows.push({
        layer: 'web',
        principal: key,
        target: route,
        action: 'open',
        expect: d.expect,
        source: d.by,
      });
    }
  }
  const manual =
    o.manual ??
    (JSON.parse(readFileSync(join(HERE, 'manual-role-matrix.json'), 'utf8')) as ManualMatrix);
  rows.push(...manualExpectedRows(manual, principals));
  return { rows, counts: countRows(rows) };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const arg = (k: string) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const gatewayUrl = arg('--gateway');
  if (!gatewayUrl) {
    process.stderr.write('usage: build-expected.ts --gateway <url> [--out <json>]\n');
    process.exit(2);
  }
  const m = await buildExpectedMatrix({ gatewayUrl });
  const out = arg('--out');
  if (out) writeFileSync(out, `${JSON.stringify(m)}\n`);
  for (const layer of ['api', 'web', 'manual'] as const) {
    const total = Object.values(m.counts[layer]).reduce((a, b) => a + b, 0);
    process.stdout.write(`${layer}: ${total} rows ${JSON.stringify(m.counts[layer])}\n`);
  }
}
