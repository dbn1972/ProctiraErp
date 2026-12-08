/**
 * E3C-N2 (UATENV-D44): a guard that sends a refusal must not let the handler
 * resolve `undefined`. The gateway registers async onSend hooks, so the first
 * send is still in flight when the handler resolves; Fastify then sends a
 * second time (ERR_HTTP_HEADERS_SENT, logged and counted as a 500). Handlers
 * `return reply` after a guard sent the reply.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryGradebookExtrasStore } from './extras-store.js';
import { gradebookPlugin } from './gradebook-plugin.js';
import { InMemoryGradebookRepository } from './in-memory-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ID = '33333333-3333-4333-8333-333333333333';

async function build(user: { tenantId?: string; id: string; roles: string[] }) {
  const warnings: string[] = [];
  const routes: Array<{ method: string; url: string }> = [];
  let onSendCalls = 0;
  const app = Fastify({
    logger: { level: 'warn', stream: { write: (line: string) => warnings.push(line) } },
  });
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routes.push({ method, url: route.url.replace(/:[A-Za-z]+/g, ID) });
    }
  });
  app.addHook('onRequest', async (request) => {
    (request as FastifyRequest & { user: typeof user }).user = user;
  });
  app.addHook('onSend', async (_request, _reply, payload) => {
    onSendCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 2));
    return payload;
  });
  await app.register(gradebookPlugin, {
    repository: new InMemoryGradebookRepository(),
    extras: new InMemoryGradebookExtrasStore(),
    prefix: '/gradebook',
  });
  await app.ready();
  return { app, routes, warnings, onSendCalls: () => onSendCalls };
}

describe('E3C-N2: gradebook routes send a refusal once', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it.each([
    [
      'a role that cannot read or write grades (403)',
      { tenantId: TENANT, roles: ['librarian'] },
      403,
    ],
    ['a portal reader with no student binding (403)', { tenantId: TENANT, roles: ['parent'] }, 403],
    ['no tenant context (401)', { roles: ['admin'] }, 401],
  ])('%s: one onSend pass per request, no double send', async (_label, partial, entriesStatus) => {
    const h = await build({ id: 'actor-1', ...partial });
    apps.push(h.app);
    expect(h.routes.length).toBeGreaterThan(20);
    const statuses: Record<string, number> = {};
    for (const route of h.routes) {
      const res = await h.app.inject({
        method: route.method as 'GET',
        url: `${route.url}?studentId=${ID}`,
        ...(route.method === 'GET' || route.method === 'DELETE' ? {} : { payload: {} }),
      });
      statuses[`${route.method} ${route.url}`] = res.statusCode;
      expect(res.statusCode, `${route.method} ${route.url}`).toBeLessThan(500);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const doubleSends = h.warnings.filter((w) => /ERR_HTTP_HEADERS_SENT|already sent/.test(w));
    expect(doubleSends.length, 'double-send warnings').toBe(0);
    expect(h.onSendCalls(), 'onSend passes').toBe(h.routes.length);
    expect(statuses['GET /gradebook/entries']).toBe(entriesStatus);
  });
});
