/**
 * t01 permission matrix (live, weekly). Phases run in this order inside one
 * file so their observations can be joined at the end:
 *   1. API reads (GET) for every principal, incl. the institution-scope pass
 *   2. web pages for every principal
 *   3. API writes (POST/PUT/PATCH), then DELETE, with missing ids and `{}` bodies
 *   4. compare: mismatches.csv, findings.csv, results.json/md
 * Writes come after the web phase so a write that slipped through cannot
 * change what the pages show.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchApiInventory,
  FindingsWriter,
  listCatalogueRoles,
  listWebRoutes,
  loadStackContext,
  principalClaims,
  repoRootFromHere,
  resolveWebRoute,
  ResultsRecorder,
  TENANTS,
  type ApiRoute,
  type StackContext,
} from '../../foundation/index.js';

import { observeApi, type ApiObservation } from './api-matrix.js';
import { compareAll, proposedPendingFixes, writeMismatches, type ModuleRoutes } from './compare.js';
import {
  apiExpectedRows,
  countRows,
  manualExpectedRows,
  type ExpectedRow,
} from './expected/build-expected.js';
import { loadGatewayModel, type GatewayModel } from './expected/gateway-model.js';
import { loadManualErrata } from './expected/manual-errata.js';
import type { ManualMatrix } from './expected/manual-matrix.js';
import { evaluateWebGuards, type WebGuardMatrix } from './expected/web-guards.js';
import { buildPrincipals, type MatrixPrincipal } from './principals.js';
import { observeWeb, type WebObservation } from './web-matrix.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const UNIT = 't01-permission-matrix';
const readJson = <T>(f: string): T => JSON.parse(readFileSync(join(HERE, f), 'utf8')) as T;

describe('t01 permission matrix', () => {
  const repoRoot = repoRootFromHere();
  let ctx: StackContext;
  let model: GatewayModel;
  let routes: ApiRoute[];
  let principals: MatrixPrincipal[];
  let uatAliases: ReturnType<typeof buildPrincipals>['uatAliases'];
  let webGuards: WebGuardMatrix;
  const api: ApiObservation[] = [];
  let web: WebObservation[] = [];
  // The (dashboard)/__tests error-boundary fixture throws on purpose.
  const isFixtureRoute = (route: string) => route.includes('%5F%5Ftests');
  let webRoutes = listWebRoutes(['web'], repoRoot).filter((r) => !isFixtureRoute(r.route));
  const log = (m: string) => process.stderr.write(`[t01] ${m}\n`);

  beforeAll(async () => {
    ctx = loadStackContext();
    model = await loadGatewayModel(repoRoot);
    routes = (await fetchApiInventory(ctx.state.urls.gateways[0] ?? '', { repoRoot })).filter(
      // Sign-in, refresh and MFA flows are outside the RBAC hook by design.
      (r) => !r.path.startsWith('/api/v1/auth') && !r.path.startsWith('/auth/'),
    );
    ({ principals, uatAliases } = buildPrincipals(listCatalogueRoles(repoRoot)));
    // Focused runs: AITEST_T01_ROLES=teacher,nurse and/or AITEST_T01_ROUTES=<regex>.
    const only = process.env['AITEST_T01_ROLES']?.split(',').filter(Boolean);
    if (only?.length) {
      principals = principals.filter((p) =>
        only.some((r) => p.key === r || p.key.startsWith(`${r}@`)),
      );
    }
    const routeRe = process.env['AITEST_T01_ROUTES'];
    if (routeRe) {
      const re = new RegExp(routeRe);
      routes = routes.filter((r) => re.test(r.path));
      webRoutes = webRoutes.filter((r) => re.test(r.route));
    }
    log(
      `${principals.length} principals, ${routes.length} API routes, ${webRoutes.length} web routes`,
    );
  });

  it('phase 1: API reads', async () => {
    const t = Date.now();
    api.push(...(await observeApi(ctx, model, principals, routes, { methods: new Set(['GET']) })));
    log(`API reads: ${api.length} requests in ${Math.round((Date.now() - t) / 1000)} s`);
    expect(api.length).toBeGreaterThan(0);
  });

  it('phase 2: web pages', async () => {
    const webPrincipals = principals.filter((p) => !p.readsOnly);
    webGuards = evaluateWebGuards({
      repoRoot,
      principals: webPrincipals.map((p) => {
        const pr = ctx.tokens.principal(p.roleIds[0] ?? '', p.tenant, {
          institutions: p.institutions,
        });
        pr.roles = p.roleIds;
        return {
          key: p.key,
          claims: { iss: 'proctira-platform', aud: 'proctira-api', ...principalClaims(pr) },
        };
      }),
      pages: webRoutes.map((r) => ({
        route: r.route,
        file: r.file,
        url: resolveWebRoute(r, ctx.fixtures, 'S').url,
      })),
    });
    const t = Date.now();
    web = await observeWeb(ctx, webPrincipals, webRoutes, { concurrency: 4 });
    log(`web: ${web.length} pages in ${Math.round((Date.now() - t) / 1000)} s`);
    expect(web.length).toBeGreaterThan(0);
  });

  it('phase 3: API writes then deletes', async () => {
    const t = Date.now();
    const writes = await observeApi(ctx, model, principals, routes, {
      methods: new Set(['POST', 'PUT', 'PATCH']),
    });
    const deletes = await observeApi(ctx, model, principals, routes, {
      methods: new Set(['DELETE']),
    });
    api.push(...writes, ...deletes);
    log(
      `API writes: ${writes.length + deletes.length} requests in ${Math.round((Date.now() - t) / 1000)} s`,
    );
    expect(writes.length).toBeGreaterThan(0);
  });

  it('phase 4: compare code, gateway, web and manual', () => {
    const outDir = ctx.outDir;
    const recorder = new ResultsRecorder(outDir, UNIT);
    const findings = new FindingsWriter(outDir, '01');
    const manual = readJson<ManualMatrix>('expected/manual-role-matrix.json');
    const moduleRoutes = readJson<ModuleRoutes>('expected/module-routes.json');
    const errata = loadManualErrata();
    const res = compareAll(
      {
        principals,
        catalogueRoleIds: new Set(listCatalogueRoles(repoRoot).map((r) => r.roleId)),
        routes,
        model,
        webGuards,
        api,
        web,
        manual,
        moduleRoutes,
        errata,
      },
      recorder,
      findings,
    );

    // Coverage.
    const pass1 = principals.filter((p) => !p.readsOnly);
    const exercised = new Set(
      api.filter((o) => o.observed !== 'unreachable').map((o) => `${o.method} ${o.path}`),
    );
    recorder.coverage(
      'API routes exercised (inventory, /auth excluded)',
      exercised.size,
      routes.length,
    );
    const gets = routes.filter((r) => r.method === 'GET');
    const resolved = new Set(
      api.filter((o) => o.method === 'GET' && o.unresolved.length === 0).map((o) => o.path),
    );
    recorder.coverage(
      'GET routes with every path param resolved to a seeded id',
      resolved.size,
      gets.length,
    );
    recorder.coverage(
      'API routes mapped to an RBAC resource',
      routes.filter((r) => r.resource && r.resource !== '__unmapped__').length,
      routes.length,
    );
    const webResolved = new Set(web.filter((o) => o.unresolved.length === 0).map((o) => o.route));
    recorder.coverage('web routes with every param resolved', webResolved.size, webRoutes.length);
    recorder.coverage(
      'web routes in the matrix (error-boundary fixture excluded)',
      webRoutes.length,
      listWebRoutes(['web'], repoRoot).length,
    );
    recorder.coverage(
      'web routes exercised',
      new Set(web.filter((o) => o.observed !== 'unreachable').map((o) => o.route)).size,
      webRoutes.length,
    );
    const catalogue = listCatalogueRoles(repoRoot);
    recorder.coverage(
      'catalogue roles exercised',
      catalogue.filter((r) => pass1.some((p) => p.key === r.roleId)).length,
      catalogue.length,
    );
    recorder.coverage('UAT role users covered (alias or own principal)', uatAliases.length, 17);
    const manualCells = manualExpectedRows(manual, principals).filter(
      (r) => !r.principal.endsWith('(not in catalogue)'),
    ).length;
    const webCompared = recorder
      .summary()
      .cases.filter((c) => c.caseId.startsWith('manual-web:') && c.outcome !== 'skip').length;
    recorder.coverage(
      'manual role x module cells compared with the web (13 columns + other roles)',
      webCompared,
      manualCells,
    );
    const prefixes = model.inventoryPrefixes();
    const matched = prefixes.filter((pre) =>
      routes.some((r) => r.path === pre || r.path.startsWith(`${pre}/`)),
    );
    recorder.coverage(
      'mutating-inventory prefixes with a live route',
      matched.length,
      prefixes.length,
    );

    // The expected matrix as data (all three code/manual sources), with counts per layer.
    const expectedRows: ExpectedRow[] = [
      ...apiExpectedRows(model, principals, routes),
      ...Object.entries(webGuards.decisions).flatMap(([key, decisions]) =>
        Object.entries(decisions).map(([route, d]) => ({
          layer: 'web' as const,
          principal: key,
          target: route,
          action: 'open' as const,
          expect: d.expect,
          source: d.by,
        })),
      ),
      ...manualExpectedRows(manual, principals),
    ];
    const expectedCounts = countRows(expectedRows);
    writeFileSync(
      join(outDir, 'expected-matrix.json'),
      JSON.stringify({ counts: expectedCounts, rows: expectedRows }),
    );
    log(`expected matrix: ${JSON.stringify(expectedCounts)}`);

    findings.write();
    writeMismatches(outDir, res.rows);
    const { md } = recorder.write();
    const failing = recorder.failures().map((c) => c.caseId);
    writeFileSync(
      join(outDir, 'proposed-pending-fixes.json'),
      `${JSON.stringify({ cases: proposedPendingFixes(failing, res.caseFindings) }, null, 2)}\n`,
    );
    writeFileSync(
      join(outDir, 'observations.json'),
      JSON.stringify({
        tenant: TENANTS.S.id,
        uatAliases,
        api: api.map((o) => [
          o.principal,
          o.method,
          o.path,
          o.status,
          o.observed,
          o.code ?? '',
          o.expected.verdict,
        ]),
        web: web.map((o) => [o.principal, o.route, o.status, o.observed, o.via.join('>')]),
      }),
    );
    const s = recorder.summary().counts;
    log(
      `cases run ${s.run}, pass ${s.pass}, fail ${s.fail}, pending-fix ${s['pending-fix']}, skip ${s.skip}`,
    );
    log(`${res.rows.length} mismatch rows, ${res.findings.length} findings; ${md}`);
    // The suite fails through results.json (runner counts fail > 0), so the
    // report is always written; this expectation keeps vitest's exit in step.
    expect(failing).toEqual([]);
  });
});
