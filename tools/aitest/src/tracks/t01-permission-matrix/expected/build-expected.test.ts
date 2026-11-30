import { describe, expect, it } from 'vitest';

import {
  listCatalogueRoles,
  listWebRoutes,
  principalClaims,
  repoRootFromHere,
} from '../../../foundation/index.js';
import { buildPrincipals } from '../principals.js';
import { apiExpectedRows, countRows } from './build-expected.js';
import { loadGatewayModel } from './gateway-model.js';
import { extractGuards, parsePublicPaths } from './web-guard-model.js';
import { evaluateWebGuards } from './web-guards.js';

const repoRoot = repoRootFromHere();
const S = '00000000-0000-4000-8000-00000000a501';

describe('gateway model (expected API layer) for three known roles', () => {
  const routes = [
    { method: 'GET', path: '/api/v1/students' },
    { method: 'GET', path: '/api/v1/students/:id' },
    { method: 'POST', path: '/api/v1/fees/invoices' },
    { method: 'GET', path: '/api/v1/tenants' },
    { method: 'GET', path: '/api/v1/notifications/preferences' },
    { method: 'GET', path: '/api/v1/no-such-segment' },
    { method: 'GET', path: '/api/v1/scim/v2/Users' },
  ];

  it('decides admin, teacher and guardian from the registry and inventory', async () => {
    const model = await loadGatewayModel(repoRoot);
    const principals = ['admin', 'teacher', 'guardian'].map((r) => ({
      key: r,
      roleIds: [r],
      tenant: 'S' as const,
      institutions: 'all' as const,
      sources: [],
    }));
    const rows = apiExpectedRows(model, principals, routes);
    const v = (p: string, t: string) =>
      rows.find((r) => r.principal === p && r.target === t)?.expect;
    expect(rows).toHaveLength(principals.length * routes.length);
    expect(v('admin', 'GET /api/v1/students')).toBe('allow');
    expect(v('admin', 'POST /api/v1/fees/invoices')).toBe('allow');
    expect(v('guardian', 'POST /api/v1/fees/invoices')).toBe('deny');
    expect(v('teacher', 'GET /api/v1/tenants')).toBe('deny');
    expect(v('admin', 'GET /api/v1/tenants')).toBe('deny');
    for (const p of ['admin', 'teacher', 'guardian']) {
      expect(v(p, 'GET /api/v1/notifications/preferences')).toBe('allow');
      expect(v(p, 'GET /api/v1/no-such-segment')).toBe('deny');
      expect(v(p, 'GET /api/v1/scim/v2/Users')).toBe('deny');
    }
    expect(rows.find((r) => r.target === 'GET /api/v1/students/:id')?.action).toBe('read');
    expect(rows.find((r) => r.target === 'GET /api/v1/students')?.action).toBe('list');
    const counts = countRows(rows);
    expect((counts.api['allow'] ?? 0) + (counts.api['deny'] ?? 0)).toBe(rows.length);
    // Platform admins pass the control plane.
    expect(model.decide(['platform_admin'], 'GET', '/api/v1/tenants').verdict).toBe('allow');
  });
  it('AIT-T01-001: mirrors which routes accept a platform-tenant token (platform-tenant.ts)', async () => {
    const model = await loadGatewayModel(repoRoot);
    expect(model.acceptsPlatformTenant(['platform_admin'], 'GET', '/api/v1/tenants')).toBe(true);
    // Reads only: a write's audit row needs a uuid tenant (lane-1 review B1).
    expect(
      model.acceptsPlatformTenant(['platform_admin'], 'POST', '/api/v1/tenants/:id/suspend'),
    ).toBe(false);
    expect(model.acceptsPlatformTenant(['ops_support'], 'GET', '/api/v1/platform/health')).toBe(
      true,
    );
    // The tenant audit-log API stays tenant-scoped (PRC-L280), reads and writes.
    expect(model.acceptsPlatformTenant(['platform_admin'], 'GET', '/api/v1/audit-logs')).toBe(
      false,
    );
    expect(
      model.acceptsPlatformTenant(['platform_admin'], 'PUT', '/api/v1/audit-logs/retention'),
    ).toBe(false);
    // Tenant routes and non-platform roles never.
    expect(model.acceptsPlatformTenant(['platform_admin'], 'GET', '/api/v1/students')).toBe(false);
    expect(model.acceptsPlatformTenant(['admin'], 'GET', '/api/v1/tenants')).toBe(false);
  });

  it('builds principals for every catalogue role, the non-S UAT users and a reads-only scope pass', () => {
    const catalogue = listCatalogueRoles(repoRoot);
    const { principals, uatAliases } = buildPrincipals(catalogue);
    expect(uatAliases).toHaveLength(17);
    for (const r of catalogue) expect(principals.some((p) => p.key === r.roleId)).toBe(true);
    expect(principals.find((p) => p.key === 'uat-platform-operator')?.tenant).toBe('platform');
    expect(principals.find((p) => p.key === 'uat-b-teacher')?.tenant).toBe('A');
    expect(principals.find((p) => p.key === 'teacher@no-institutions')?.readsOnly).toBe(true);
    expect(principals.some((p) => p.key === 'guardian@no-institutions')).toBe(false);
  });
});

describe('web guard model (expected web layer)', () => {
  it('extracts hard guards, either-or guards and soft uses', () => {
    const g = extractGuards(
      `if (!canAccessDashboardDomain(session, 'reports') && !canAccessReportRoleDashboard(session)) {}
       if (!(await hasSessionPermission('examination', 'create'))) {}
       <RequireRoutePermission resource="lms" action="update" returnTo="/lms/bank">
       const lists = canAccessTenantWideHealthLists(session.user.roles ?? []);`,
      'f.tsx',
    );
    expect(g.hard.map((h) => [h.fn, h.args])).toEqual([
      ['canAccessDashboardDomain', ['reports']],
      ['hasSessionPermission', ['examination', 'create']],
      ['RequireRoutePermission', ['lms', 'update']],
    ]);
    expect(g.hard[0]?.anyOf?.map((x) => x.fn)).toEqual([
      'canAccessDashboardDomain',
      'canAccessReportRoleDashboard',
    ]);
    expect(g.soft.map((x) => x.fn)).toEqual(['canAccessTenantWideHealthLists']);
  });

  it('reads PUBLIC_PATHS without commented entries', () => {
    expect(
      parsePublicPaths(
        "const PUBLIC_PATHS = [\n  '/login',\n  // '/mfa-setup' is not public\n  '/legal',\n];",
      ),
    ).toEqual(['/login', '/legal']);
  });

  it('evaluates the real web guards for teacher, nurse, guardian and the platform operator', () => {
    const pages = listWebRoutes(['web'], repoRoot)
      .filter((r) =>
        ['/', '/students', '/fees', '/health', '/admin/users', '/parent', '/login'].includes(
          r.route,
        ),
      )
      .map((r) => ({ route: r.route, file: r.file, url: r.route }));
    const claims = (role: string, tenantId = S) => ({
      iss: 'proctira-platform',
      aud: 'proctira-api',
      ...principalClaims({ sub: `t-${role}`, tenantId, roles: [role] }),
    });
    const m = evaluateWebGuards({
      repoRoot,
      principals: [
        { key: 'teacher', claims: claims('teacher') },
        { key: 'nurse', claims: claims('nurse') },
        { key: 'guardian', claims: claims('guardian') },
        { key: 'operator', claims: claims('platform_admin', 'platform') },
      ],
      pages,
    });
    const e = (k: string, r: string) => m.decisions[k]?.[r]?.expect;
    expect(e('teacher', '/students')).toBe('open');
    expect(e('teacher', '/fees')).toBe('denied');
    expect(e('teacher', '/health')).toBe('denied');
    expect(e('nurse', '/students')).toBe('open');
    // The health home also calls a guard to pick lists, so the model leaves it open-or-denied.
    expect(e('nurse', '/health')).toBe('open-or-denied');
    expect(e('teacher', '/admin/users')).toBe('denied');
    expect(e('guardian', '/')).toBe('portal-P');
    expect(e('guardian', '/students')).toBe('denied');
    expect(e('guardian', '/parent')).toBe('open');
    expect(e('operator', '/students')).toBe('login');
    expect(e('teacher', '/login')).toBe('public');
  }, 120_000);
});
