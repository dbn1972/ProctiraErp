/**
 * PRC-L527: GET /tenants (platform-admin console) pages on request and keeps the frozen
 * `{ items, data }` list without paging parameters.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { platformAdminUiPlugin } from './platform-admin-ui-plugin.js';

// Same isolation as platform-admin-console-contract.test.ts: the in-memory console store.
vi.hoisted(() => {
  delete process.env['DATABASE_URL'];
});

const PLATFORM_ROLES = [{ roleId: 'platform_admin', roleName: 'Platform admin', areaId: null }];

type TenantsBody = {
  items: Array<{ id: string }>;
  data: Array<{ id: string }>;
  meta: { source: string; page?: number; pageSize?: number; totalItems?: number };
};

describe('GET /tenants opt-in paging (PRC-L527)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { user: unknown }).user = {
        sub: 'op-1',
        email: 'op1@proctira.org',
        roles: PLATFORM_ROLES,
      };
    });
    await app.register(platformAdminUiPlugin);
    await app.ready();
    for (const n of [1, 2, 3]) {
      const res = await app.inject({
        method: 'POST',
        url: '/tenants',
        payload: {
          name: `Paging School ${n}`,
          slug: `paging-${n}-${Math.random().toString(36).slice(2, 8)}`,
          contactEmail: 'it@school.test',
          plan: 'standard',
          region: 'ap-south-1',
        },
      });
      expect(res.statusCode).toBe(201);
    }
  });

  afterEach(async () => {
    await app.close();
  });

  it('pages the tenant list with totals over every match', async () => {
    const all = (await app.inject({ method: 'GET', url: '/tenants' })).json() as TenantsBody;
    expect(all.meta).toEqual({ source: 'console-document' });
    expect(all.items.length).toBeGreaterThanOrEqual(3);

    const res = await app.inject({ method: 'GET', url: '/tenants?page=1&pageSize=2' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as TenantsBody;
    expect(body.items).toHaveLength(2);
    expect(body.data).toEqual(body.items);
    expect(body.meta).toMatchObject({ page: 1, pageSize: 2, totalItems: all.items.length });
    expect(body.items.map((t) => t.id)).toEqual(all.items.slice(0, 2).map((t) => t.id));
  });

  it('rejects pageSize above 100', async () => {
    const res = await app.inject({ method: 'GET', url: '/tenants?pageSize=101' });
    expect(res.statusCode).toBe(400);
  });
});
