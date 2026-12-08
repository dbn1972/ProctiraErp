/**
 * E3C-N2 (UATENV-D44): a guard that sends a refusal must not let the handler
 * resolve `undefined`. The gateway registers async onSend hooks, so the first
 * send is still in flight when the handler resolves; Fastify then sends a
 * second time (ERR_HTTP_HEADERS_SENT, logged and counted as a 500). Handlers
 * `return reply` after a guard sent the reply.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { feesPlugin } from './fees-plugin.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const ID = '00000000-0000-4000-8000-0000000000c3';

async function build(roles: unknown) {
  const warnings: string[] = [];
  const routes: Array<{ method: string; url: string }> = [];
  let onSendCalls = 0;
  const app = Fastify({
    logger: { level: 'warn', stream: { write: (line: string) => warnings.push(line) } },
  });
  app.decorateRequest('tenantId', '');
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routes.push({ method, url: route.url.replace(/:[A-Za-z]+/g, ID) });
    }
  });
  app.addHook('onRequest', async (request) => {
    (request as { tenantId?: string }).tenantId = TENANT;
    (request as { user?: { sub: string; roles: unknown } }).user = { sub: 'user-test', roles };
  });
  app.addHook('onSend', async (_request, _reply, payload) => {
    onSendCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 2));
    return payload;
  });
  await app.register(feesPlugin, { repository: new InMemoryFeesRepository(), prefix: '/fees' });
  await app.ready();
  return { app, routes, warnings, onSendCalls: () => onSendCalls };
}

describe('E3C-N2: fees routes send a refusal once', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it.each([
    ['a staff role without finance access', ['teacher']],
    ['a role without any fees read (resolveFeesReadScope denies)', ['librarian']],
  ])('%s: one onSend pass per request, no double send', async (_label, roles) => {
    const h = await build(roles);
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
    expect(statuses['GET /fees/invoices']).toBe(403);
  });
});
