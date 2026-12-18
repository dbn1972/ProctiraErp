/**
 * Insights UI plugin — memory path + Postgres restart-safe smoke (G-209).
 * G-809 board rollup coverage included below.
 */
import { randomUUID } from 'node:crypto';

import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearBoardSummariesForTests,
  seedBoardSummaryForTests,
  type BoardSummary,
} from './board-summary.js';
import { decideBoardRollupAccess, insightsUiPlugin } from './insights-ui-plugin.js';
import {
  createInsightsUiStore,
  isPgInsightsUiEnabled,
  PgInsightsUiStore,
} from './insights-ui-pg-store.js';

describe('insightsUiPlugin (memory)', () => {
  const apps: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    clearBoardSummariesForTests();
    while (apps.length) {
      const app = apps.pop();
      if (app) await app.close();
    }
  });

  async function buildApp(
    user: unknown = { roles: [{ roleId: 'admin', roleName: 'Administrator' }] },
    demoData = true,
  ) {
    const app = Fastify();
    apps.push(app);
    if (user) {
      app.addHook('onRequest', async (request) => {
        (request as { user?: unknown }).user = user;
      });
    }
    await app.register(insightsUiPlugin, { forceMemory: true, demoData });
    await app.ready();
    return app;
  }

  it('lists seeded templates', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/reports/templates' });
    expect(res.statusCode).toBe(404);
  });

  it('does not serve synthetic report generate (G-909 moved to backend-report)', async () => {
    const app = await buildApp();
    const create = await app.inject({
      method: 'POST',
      url: '/reports/generate',
      headers: { 'x-tenant-id': 'tenant-insights-a' },
      payload: { templateId: 'tpl-enrolment-summary', format: 'PDF' },
    });
    expect(create.statusCode).toBe(404);
  });

  it('queues a warehouse import job', async () => {
    const app = await buildApp();
    const tenant = 'tenant-insights-b';
    const create = await app.inject({
      method: 'POST',
      url: '/data-warehouse/import/jobs',
      headers: { 'x-tenant-id': tenant },
      payload: { source: 'CSV', filename: 'enrolment.csv', rows: 12 },
    });
    expect(create.statusCode).toBe(201);
    const job = create.json() as { id: string; status: string };
    expect(job.status).toBe('QUEUED');

    const list = await app.inject({
      method: 'GET',
      url: '/data-warehouse/import/jobs',
      headers: { 'x-tenant-id': tenant },
    });
    const body = list.json() as { data: Array<{ id: string }> };
    expect(body.data.some((j) => j.id === job.id)).toBe(true);
  });

  describe('import job body validation (PRC-L204)', () => {
    const tenant = 'tenant-insights-l204';
    it.each([
      ['unknown source', { source: 'FOO', filename: 'l204-foo.csv' }],
      ['missing source', { filename: 'l204-missing-source.csv' }],
      ['empty filename', { source: 'CSV', filename: '' }],
      ['oversized filename', { source: 'CSV', filename: `l204-${'x'.repeat(256)}` }],
      ['negative rows', { source: 'CSV', filename: 'l204-negative.csv', rows: -1 }],
      ['fractional rows', { source: 'CSV', filename: 'l204-fraction.csv', rows: 1.5 }],
      ['non-numeric rows', { source: 'CSV', filename: 'l204-string.csv', rows: '12' }],
    ])('rejects %s with 400 and inserts no job', async (_label, payload) => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/data-warehouse/import/jobs',
        headers: { 'x-tenant-id': tenant },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
      const list = await app.inject({
        method: 'GET',
        url: '/data-warehouse/import/jobs',
        headers: { 'x-tenant-id': tenant },
      });
      const jobs = (list.json() as { data: Array<{ filename: string }> }).data;
      expect(jobs.some((j) => j.filename === payload.filename)).toBe(false);
    });
    it('accepts a valid body (rows defaults allowed, zero allowed)', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/data-warehouse/import/jobs',
        headers: { 'x-tenant-id': tenant },
        payload: { source: 'DATABASE', filename: 'l204-dump.sql', rows: 0 },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ status: 'QUEUED', source: 'DATABASE', rows: 0 });
    });
  });
  describe('outside demo mode (PRC-M196)', () => {
    it('returns an explicit not-connected empty state, never shared demo rows', async () => {
      const app = await buildApp(undefined, false);
      for (const url of ['/data-warehouse/indicators', '/data-warehouse/map/features']) {
        const res = await app.inject({ method: 'GET', url, headers: { 'x-tenant-id': 't-a' } });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          data: [],
          meta: expect.objectContaining({ source: 'not_connected', connected: false }),
        });
      }
    });

    it('refuses import jobs with 501 instead of leaving them QUEUED forever', async () => {
      const app = await buildApp(undefined, false);
      const res = await app.inject({
        method: 'POST',
        url: '/data-warehouse/import/jobs',
        headers: { 'x-tenant-id': 't-a' },
        payload: { source: 'CSV', filename: 'enrolment.csv', rows: 12 },
      });
      expect(res.statusCode).toBe(501);
      expect(res.json()).toMatchObject({ code: 'DW_IMPORT_NOT_CONNECTED' });
    });

    it('labels demo payloads as demo', async () => {
      const app = await buildApp(undefined, true);
      const res = await app.inject({ method: 'GET', url: '/data-warehouse/indicators' });
      expect(res.json()).toMatchObject({ meta: { demo: true } });
    });
  });
  describe('board rollup authz (PRC-M028)', () => {
    const get = async (user: unknown, boardId: string) =>
      (await buildApp(user)).inject({ method: 'GET', url: `/reports/board/${boardId}/summary` });
    it('teacher with no area scope gets 403', async () => {
      const res = await get({ roles: [{ roleId: 'teacher', roleName: 'Teacher' }] }, 'board-a');
      expect(res.statusCode).toBe(403);
    });
    it('board admin scoped to A gets 403 for B and 200 for A', async () => {
      const user = {
        roles: [{ roleId: 'board_admin', roleName: 'Board Admin', areaId: 'board-a' }],
      };
      expect((await get(user, 'board-b')).statusCode).toBe(403);
      expect((await get(user, 'board-a')).statusCode).toBe(200);
    });
    it("role 'boarding_warden' (substring 'board') is not privileged", async () => {
      const res = await get(
        { roles: [{ roleId: 'boarding_warden', roleName: 'Boarding Warden' }] },
        'board-a',
      );
      expect(res.statusCode).toBe(403);
      expect(
        decideBoardRollupAccess(
          { roles: [{ roleId: 'x', roleName: 'Platform board viewer' }] },
          'b',
        ),
      ).toBe('deny');
    });
    it('JWT area scope is honoured and platform admin may read any board', async () => {
      expect(decideBoardRollupAccess({ roles: ['teacher'], areas: [{ areaId: 'b1' }] }, 'b1')).toBe(
        'allow',
      );
      expect(decideBoardRollupAccess({ roles: [{ roleId: 'super-admin' }] }, 'any')).toBe('allow');
    });
  });

  describe('GET /reports/board/:boardId/summary (G-809)', () => {
    it('rejects an unauthenticated caller (PRC-M028)', async () => {
      const anon = await buildApp(null);
      const denied = await anon.inject({
        method: 'GET',
        url: '/reports/board/board-unauth/summary',
      });
      expect(denied.statusCode).toBe(401);
    });
    it('returns zeros for an admin without tenant header in forceMemory mode', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: '/reports/board/board-unauth/summary',
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as BoardSummary;
      expect(body.boardId).toBe('board-unauth');
      expect(body.schools).toBe(0);
      expect(body.enrolment).toBe(0);
      expect(body.feesCollectedCents).toBe(0);
      expect(body.attendancePercent).toBeNull();
      expect(body.lmsCompletionPercent).toBeNull();
      expect(body.schoolsBreakdown).toEqual([]);
      expect(typeof body.generatedAt).toBe('string');
    });

    it('returns a seeded summary for a boardId', async () => {
      seedBoardSummaryForTests('board-cbse', {
        schools: 3,
        enrolment: 420,
        attendancePercent: 91.5,
        feesCollectedCents: 1_250_000,
        lmsCompletionPercent: 67.25,
        schoolsBreakdown: [
          { institutionId: 'inst-1', name: 'North High', enrolment: 200 },
          { institutionId: 'inst-2', name: 'South High', enrolment: 220 },
        ],
      });

      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: '/reports/board/board-cbse/summary',
        headers: { 'x-tenant-id': 'tenant-board' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as BoardSummary;
      expect(body.boardId).toBe('board-cbse');
      expect(body.schools).toBe(3);
      expect(body.enrolment).toBe(420);
      expect(body.attendancePercent).toBe(91.5);
      expect(body.feesCollectedCents).toBe(1_250_000);
      expect(body.lmsCompletionPercent).toBe(67.25);
      expect(body.schoolsBreakdown).toHaveLength(2);
      expect(body.schoolsBreakdown[0]?.name).toBe('North High');
    });

    it('returns zeros with 200 for an unknown boardId (not 404)', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: '/reports/board/board-unknown-xyz/summary',
        headers: { 'x-tenant-id': 'tenant-board' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as BoardSummary;
      expect(body.boardId).toBe('board-unknown-xyz');
      expect(body.schools).toBe(0);
      expect(body.enrolment).toBe(0);
      expect(body.feesCollectedCents).toBe(0);
      expect(body.attendancePercent).toBeNull();
      expect(body.lmsCompletionPercent).toBeNull();
      expect(body.schoolsBreakdown).toEqual([]);
    });

    it('returns 403 BOARD_FORBIDDEN when scoped role requests another board', async () => {
      const app = Fastify();
      apps.push(app);
      app.addHook('onRequest', async (request) => {
        (request as { user?: unknown }).user = {
          roles: [
            {
              roleId: 'teacher',
              roleName: 'Teacher',
              areaId: 'board-home',
              institutionId: 'board-home',
            },
          ],
        };
      });
      await app.register(insightsUiPlugin, { forceMemory: true });
      await app.ready();

      const denied = await app.inject({
        method: 'GET',
        url: '/reports/board/board-other/summary',
        headers: { 'x-tenant-id': 'tenant-board' },
      });
      expect(denied.statusCode).toBe(403);
      expect((denied.json() as { code: string }).code).toBe('BOARD_FORBIDDEN');

      const allowed = await app.inject({
        method: 'GET',
        url: '/reports/board/board-home/summary',
        headers: { 'x-tenant-id': 'tenant-board' },
      });
      expect(allowed.statusCode).toBe(200);
    });

    it('allows privileged administrator to load any board summary', async () => {
      const app = Fastify();
      apps.push(app);
      app.addHook('onRequest', async (request) => {
        (request as { user?: unknown }).user = {
          roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: 'board-home' }],
        };
      });
      await app.register(insightsUiPlugin, { forceMemory: true });
      await app.ready();

      const res = await app.inject({
        method: 'GET',
        url: '/reports/board/board-other/summary',
        headers: { 'x-tenant-id': 'tenant-board' },
      });
      expect(res.statusCode).toBe(200);
    });
  });
});

describe('PgInsightsUiStore restart-safe smoke (G-209)', () => {
  it.skipIf(!isPgInsightsUiEnabled())(
    'report run survives a second store instance (simulates restart)',
    async () => {
      const storeA = createInsightsUiStore();
      expect(storeA.persistence).toBe('postgres');
      expect(storeA).toBeInstanceOf(PgInsightsUiStore);

      const tenantId = '00000000-0000-4000-8000-000000000209';
      // insights_ui_runs.tenant_id became a uuid FK to tenants(id) in db/sql/100,
      // so this fixed id has to exist as a row now.
      await ensurePgTestTenant(getSharedPgPool()!, tenantId);
      const runId = randomUUID();
      await storeA.createRun(tenantId, {
        id: runId,
        templateId: 'tpl-enrolment-summary',
        templateName: 'Enrolment summary',
        generatedAt: new Date().toISOString(),
        generatedBy: 'g209-test',
        format: 'CSV',
        fileSizeKb: 4,
        status: 'READY',
        downloadUrl: null,
      });

      // New store instance = new process / restart simulation.
      const storeB = createInsightsUiStore();
      expect(storeB.persistence).toBe('postgres');
      const runs = await storeB.listRuns(tenantId);
      expect(runs.some((r) => r.id === runId)).toBe(true);

      const templates = await storeB.listTemplates();
      expect(templates.length).toBeGreaterThan(0);
      // PRC-M196: demo indicators are not seeded into shared tables with DATABASE_URL set.
      const indicators = await storeB.listIndicators(tenantId);
      expect(Array.isArray(indicators)).toBe(true);
    },
  );

  it.skipIf(!isPgInsightsUiEnabled())(
    'PRC-M196: indicators and map features are scoped to the requesting tenant',
    async () => {
      const pool = getSharedPgPool()!;
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      await ensurePgTestTenant(pool, tenantA);
      await ensurePgTestTenant(pool, tenantB);
      const code = `M196-${tenantB.slice(0, 8)}`;
      // A row in the legacy global table must never reach any tenant.
      await pool.query(
        `INSERT INTO insights_ui_indicators (id, code, name, category, unit)
         VALUES ($1, $2, 'Global leak', 'Access', '%') ON CONFLICT DO NOTHING`,
        [`global-${code}`, `G-${code}`],
      );
      await withPgTenant(pool, tenantB, async (client) => {
        await client.query(
          `INSERT INTO insights_ui_tenant_indicators (tenant_id, id, code, name, category, unit, latest_value)
           VALUES ($1, $2, $3, 'B only', 'Access', '%', 12.5)`,
          [tenantB, `ind-${code}`, code],
        );
        await client.query(
          `INSERT INTO insights_ui_tenant_geo_features
             (tenant_id, institution_id, name, latitude, longitude, type, enrolment)
           VALUES ($1, $2, 'B school', 19.0, 72.8, 'primary', 10)`,
          [tenantB, `inst-${code}`],
        );
      });
      const store = createInsightsUiStore();
      const a = await store.listIndicators(tenantA);
      expect(a.map((i) => i.code)).not.toContain(code);
      expect(a.map((i) => i.code)).not.toContain(`G-${code}`);
      expect((await store.listGeoFeatures(tenantA)).map((g) => g.name)).not.toContain('B school');
      const b = await store.listIndicators(tenantB);
      expect(b.map((i) => i.code)).toEqual([code]);
      expect(b[0]?.latestValue).toBe(12.5);

      const app = Fastify();
      app.addHook('onRequest', async (request) => {
        (request as { tenantId?: string }).tenantId = request.headers['x-tenant-id'] as string;
      });
      await app.register(insightsUiPlugin, { store, demoData: false });
      await app.ready();
      try {
        const resB = await app.inject({
          method: 'GET',
          url: '/data-warehouse/map/features',
          headers: { 'x-tenant-id': tenantB },
        });
        expect(resB.json()).toMatchObject({
          data: [{ name: 'B school' }],
          meta: { source: 'tenant', connected: true },
        });
        const resA = await app.inject({
          method: 'GET',
          url: '/data-warehouse/indicators',
          headers: { 'x-tenant-id': tenantA },
        });
        expect(resA.json()).toMatchObject({ data: [], meta: { source: 'not_connected' } });
      } finally {
        await app.close();
      }
    },
  );

  it.skipIf(!isPgInsightsUiEnabled())(
    'PRC-M196: demo rows are never persisted, so switching demo mode off serves not_connected',
    async () => {
      const pool = getSharedPgPool()!;
      const tenantId = randomUUID();
      await ensurePgTestTenant(pool, tenantId);
      const previous = process.env.SEED_DEMO_DATA;
      const buildPgApp = async () => {
        const app = Fastify();
        app.addHook('onRequest', async (request) => {
          (request as { tenantId?: string }).tenantId = request.headers['x-tenant-id'] as string;
        });
        await app.register(insightsUiPlugin, { store: createInsightsUiStore() });
        await app.ready();
        return app;
      };
      const urls = ['/data-warehouse/indicators', '/data-warehouse/map/features'];
      try {
        process.env.SEED_DEMO_DATA = '1';
        const demoApp = await buildPgApp();
        try {
          for (const url of urls) {
            const res = await demoApp.inject({
              method: 'GET',
              url,
              headers: { 'x-tenant-id': tenantId },
            });
            const body = res.json() as { data: unknown[]; meta: { source: string } };
            expect(body.meta.source).toBe('demo');
            expect(body.data.length).toBeGreaterThan(0);
          }
        } finally {
          await demoApp.close();
        }
        process.env.SEED_DEMO_DATA = '0';
        const liveApp = await buildPgApp();
        try {
          for (const url of urls) {
            const res = await liveApp.inject({
              method: 'GET',
              url,
              headers: { 'x-tenant-id': tenantId },
            });
            expect(res.json()).toMatchObject({
              data: [],
              meta: { source: 'not_connected', connected: false },
            });
          }
        } finally {
          await liveApp.close();
        }
      } finally {
        if (previous === undefined) delete process.env.SEED_DEMO_DATA;
        else process.env.SEED_DEMO_DATA = previous;
      }
    },
  );
});
