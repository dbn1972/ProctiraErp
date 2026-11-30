/**
 * Unit tests for Workflow UI aggregate routes (tenant + RBAC + mutations).
 */
import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { workflowUiPlugin } from './workflow-ui-plugin.js';
import {
  WORKFLOW_APPROVAL_PENDING_ID,
  WORKFLOW_DEF_TRANSFER_ID,
  WORKFLOW_DEMO_TENANT_ID,
} from './workflow-ui-seed.js';

// UAT-API-006: these cases assert the seeded in-memory store. forceMemory picks the
// store, but the seed itself follows shouldSeedDemoData(), which (PRC-L207) seeds only
// when DATABASE_URL is unset outside production. Remove a runner-exported DATABASE_URL
// before any import so it does not empty the seed. A local packages/shared/database/.env
// can still set it during import (Prisma client autoload), as before.
vi.hoisted(() => {
  delete process.env['DATABASE_URL'];
});

// Alias kept for readability in assertions below.
const PENDING_APPROVAL_ID = WORKFLOW_APPROVAL_PENDING_ID;

type TestUser = {
  sub: string;
  tenantId?: string;
  roles: Array<{ roleId: string; roleName: string; areaId: string }>;
};

function setUser(request: FastifyRequest, user: TestUser, tenantId?: string) {
  const req = request as FastifyRequest & { user?: TestUser; tenantId?: string };
  req.user = user as FastifyRequest['user'] & TestUser;
  if (tenantId) req.tenantId = tenantId;
}

describe('workflowUiPlugin', () => {
  const apps: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    while (apps.length) {
      const app = apps.pop();
      if (app) await app.close();
    }
  });

  async function buildApp() {
    const app = Fastify();
    apps.push(app);
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();
    return app;
  }

  it('returns 403 when caller lacks a workflow role', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/workflows/definitions',
      headers: { 'x-tenant-id': WORKFLOW_DEMO_TENANT_ID },
    });
    expect(res.statusCode).toBe(403);
  });

  async function listDefinitionsAs(roles: TestUser['roles']) {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(request, { sub: 'u1', tenantId: WORKFLOW_DEMO_TENANT_ID, roles });
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();
    return app.inject({ method: 'GET', url: '/workflows/definitions' });
  }

  it('UATENV-D25: admits the workflow roles by role id, whatever the display name', async () => {
    // Catalogue display names (packages/shared/auth rbac.ts DEFAULT_ROLES).
    for (const roles of [
      [{ roleId: 'admin', roleName: 'Administrator', areaId: 'area-1' }],
      [{ roleId: 'super-admin', roleName: 'Super Administrator', areaId: 'area-1' }],
      [{ roleId: 'principal', roleName: 'Principal', areaId: 'area-1' }],
    ]) {
      const res = await listDefinitionsAs(roles);
      expect(res.statusCode, roles[0]!.roleId).toBe(200);
    }
  });

  it('UATENV-D25: refuses a role whose display name, not id, is a workflow role', async () => {
    // roleName is tenant-editable text: a custom role named "ADMIN" is not admin.
    for (const roles of [
      [{ roleId: 'custom-role-1', roleName: 'ADMIN', areaId: 'area-1' }],
      [{ roleId: 'teacher', roleName: 'PRINCIPAL', areaId: 'area-1' }],
      [{ roleId: 'teacher', roleName: 'Teacher', areaId: 'area-1' }],
      [{ roleId: 'staff', roleName: 'Staff', areaId: 'area-1' }],
      [{ roleId: 'platform_admin', roleName: 'Platform Administrator', areaId: 'area-1' }],
    ]) {
      const res = await listDefinitionsAs(roles);
      expect(res.statusCode, `${roles[0]!.roleId}/${roles[0]!.roleName}`).toBe(403);
      expect(res.json()).toMatchObject({ code: 'WORKFLOW_ACCESS_DENIED' });
    }
  });

  it('E2E-N3: a denial is sent once, with an async onSend hook as in the gateway', async () => {
    // The gateway registers async onSend hooks, so the first send is still in
    // flight when the handler resolves. A handler that resolves `undefined` then
    // makes Fastify send again: ERR_HTTP_HEADERS_SENT, logged and counted as 500.
    const warnings: string[] = [];
    const app = Fastify({
      logger: {
        level: 'warn',
        stream: { write: (line: string) => warnings.push(line) },
      },
    });
    let onSendCalls = 0;
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(
        request,
        {
          sub: 'u1',
          roles: [{ roleId: 'teacher', roleName: 'Teacher', areaId: 'area-1' }],
        },
        WORKFLOW_DEMO_TENANT_ID,
      );
    });
    app.addHook('onSend', async (_request, _reply, payload) => {
      onSendCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return payload;
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();
    for (const url of [
      '/workflows/approvals/pending',
      '/workflows/definitions',
      '/workflows/definitions/x',
      '/workflows/instances',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toMatchObject({ code: 'WORKFLOW_ACCESS_DENIED' });
    }
    for (const url of [
      '/workflows/definitions',
      `/workflows/approvals/${PENDING_APPROVAL_ID}/approve`,
      `/workflows/approvals/${PENDING_APPROVAL_ID}/reject`,
    ]) {
      const res = await app.inject({ method: 'POST', url, payload: {} });
      expect(res.statusCode, url).toBe(403);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warnings.join('\n')).not.toMatch(/ERR_HTTP_HEADERS_SENT|already sent/);
    // One onSend pass per request (7 requests); a double send runs it twice.
    expect(onSendCalls).toBe(7);
  });

  it('returns 400 when workflow role is present but tenant is missing', async () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(request, {
        sub: 'u1',
        roles: [{ roleId: 'principal', roleName: 'PRINCIPAL', areaId: 'area-1' }],
      });
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/workflows/definitions' });
    expect(res.statusCode).toBe(400);
  });

  it('returns seeded definitions for matching tenant + role', async () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(
        request,
        {
          sub: 'u1',
          tenantId: WORKFLOW_DEMO_TENANT_ID,
          roles: [{ roleId: 'admin', roleName: 'TENANT_ADMIN', areaId: 'area-1' }],
        },
        WORKFLOW_DEMO_TENANT_ID,
      );
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/workflows/definitions',
      headers: { 'x-tenant-id': WORKFLOW_DEMO_TENANT_ID },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ id: string }> };
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.some((d) => d.id === WORKFLOW_DEF_TRANSFER_ID)).toBe(true);
  });

  it('returns empty list for a different tenant (cross-tenant deny)', async () => {
    const otherTenant = '11111111-1111-4111-8111-111111111111';
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(
        request,
        {
          sub: 'u1',
          tenantId: otherTenant,
          roles: [{ roleId: 'admin', roleName: 'TENANT_ADMIN', areaId: 'area-1' }],
        },
        otherTenant,
      );
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/workflows/definitions',
      headers: { 'x-tenant-id': otherTenant },
    });
    expect(res.statusCode).toBe(200);
    // PRC-M022: the definitions list carries paging totals.
    expect(res.json()).toEqual({
      data: [],
      meta: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 },
    });
  });

  it('creates a definition and lists pending approvals for authorize tenant', async () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(
        request,
        {
          sub: 'u1',
          tenantId: WORKFLOW_DEMO_TENANT_ID,
          roles: [{ roleId: 'admin', roleName: 'SUPER_ADMIN', areaId: 'area-1' }],
        },
        WORKFLOW_DEMO_TENANT_ID,
      );
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();

    const create = await app.inject({
      method: 'POST',
      url: '/workflows/definitions',
      headers: {
        'x-tenant-id': WORKFLOW_DEMO_TENANT_ID,
        'content-type': 'application/json',
      },
      payload: {
        name: 'Exam paper release',
        module: 'examination',
        steps: [{ name: 'Controller review', approverRole: 'EXAM_CONTROLLER' }],
      },
    });
    expect(create.statusCode).toBe(201);
    const created = create.json() as { id: string; name: string };
    expect(created.name).toBe('Exam paper release');
    expect(created.id).toBeTruthy();

    const pending = await app.inject({
      method: 'GET',
      url: '/workflows/approvals/pending',
    });
    expect(pending.statusCode).toBe(200);
    const body = pending.json() as { data: Array<{ id: string }> };
    expect(body.data.some((a) => a.id === PENDING_APPROVAL_ID)).toBe(true);
  });

  it('approves a pending approval and clears it from the queue', async () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', async (request) => {
      setUser(
        request,
        {
          sub: 'u1',
          tenantId: WORKFLOW_DEMO_TENANT_ID,
          // PRC-M021: the step role matches on roleId only (roleName is display text).
          roles: [{ roleId: 'district_admin', roleName: 'DISTRICT_ADMIN', areaId: 'area-1' }],
        },
        WORKFLOW_DEMO_TENANT_ID,
      );
    });
    await app.register(workflowUiPlugin, { forceMemory: true });
    await app.ready();

    const approve = await app.inject({
      method: 'POST',
      url: `/workflows/approvals/${PENDING_APPROVAL_ID}/approve`,
    });
    expect(approve.statusCode).toBe(200);

    const pending = await app.inject({
      method: 'GET',
      url: '/workflows/approvals/pending',
    });
    const body = pending.json() as { data: Array<{ id: string }> };
    expect(body.data.some((a) => a.id === PENDING_APPROVAL_ID)).toBe(false);
  });
});
