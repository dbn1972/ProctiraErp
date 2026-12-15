/**
 * PRC-L569: install configure/finalize mutations record an actor and an audit event.
 *
 * Failing-first: on base the routes passed no request context to the service and
 * nothing was recorded: the run had no actor and no event existed for a successful,
 * refused or failed configure/finalize. With the fix each attempt appends one event
 * (actor = install-token fingerprint, client IP, User-Agent, outcome, no config or
 * secret) and the run carries who started and who finalized it.
 */
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryBootstrapStore } from './bootstrap-store';
import { installPlugin } from './install-plugin';
import type { InstallAuditEvent } from './types';

const TOKEN = 'install-audit-token-L569';
const ACTOR = `install-token:${createHash('sha256').update(TOKEN).digest('hex').slice(0, 12)}`;
const UA = 'InstallWizard/1.0 (L569)';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function app() {
  const store = new InMemoryBootstrapStore();
  const sunk: InstallAuditEvent[] = [];
  const instance = Fastify();
  apps.push(instance);
  await instance.register(installPlugin, {
    store,
    installToken: TOKEN,
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    auditSink: { record: async (event) => void sunk.push(event) },
  });
  await instance.ready();
  const post = (url: string, payload?: unknown) =>
    instance.inject({
      method: 'POST',
      url,
      headers: { 'x-install-token': TOKEN, 'user-agent': UA },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  return { store, sunk, post };
}

const CONFIGS = {
  cdn: { adapter: 'nginx', baseUrl: 'https://cdn.example.com', tenantAware: true },
  database: {
    provider: 'postgresql',
    host: 'db.example.com',
    port: 5432,
    database: 'proctira',
    username: 'admin',
    password: 'db-secret-L569',
  },
  storage: { adapter: 's3', bucket: 'files', region: 'ap-south-1' },
  cache: { adapter: 'memory' },
  queue: {
    backend: 'rabbitmq',
    rabbitmq: { url: 'amqps://mq.example.com', exchange: 'proctira' },
  },
} as const;

describe('PRC-L569 install mutations are audited', () => {
  it('records actor, IP, User-Agent and outcome for succeeded and refused attempts', async () => {
    const { store, sunk, post } = await app();
    expect((await post('/install/configure/cdn', CONFIGS.cdn)).statusCode).toBe(200);
    // Out of order: refused (storage before database).
    expect((await post('/install/configure/storage', CONFIGS.storage)).statusCode).not.toBe(200);
    // Finalize with missing steps: refused.
    expect((await post('/install/finalize')).statusCode).not.toBe(200);

    expect(sunk.map((e) => [e.action, e.step, e.outcome])).toEqual([
      ['install.configure', 'cdn', 'succeeded'],
      ['install.configure', 'storage', 'refused'],
      ['install.finalize', null, 'refused'],
    ]);
    const events = store.getAllEvents();
    for (const event of events) {
      expect(event).toMatchObject({ actor: ACTOR, ip: '127.0.0.1', userAgent: UA });
      expect(event.runId).toBe(store.getAllRuns()[0]!.id);
    }
    expect(sunk.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(store.getAllRuns()[0]).toMatchObject({
      startedBy: ACTOR,
      startedIp: '127.0.0.1',
      startedUserAgent: UA,
    });
  });

  it('a successful finalize stamps the run and its event; no config or secret is logged', async () => {
    const { store, post } = await app();
    for (const step of ['cdn', 'database', 'storage', 'cache', 'queue'] as const) {
      expect((await post(`/install/configure/${step}`, CONFIGS[step])).statusCode).toBe(200);
    }
    expect((await post('/install/finalize')).statusCode).toBe(200);
    // Locked after finalize: the attempt is still recorded, as refused.
    expect((await post('/install/configure/cdn', CONFIGS.cdn)).statusCode).toBe(409);

    expect(store.getAllRuns()[0]).toMatchObject({
      status: 'completed',
      completedBy: ACTOR,
      completedIp: '127.0.0.1',
      completedUserAgent: UA,
    });
    const events = store.getAllEvents();
    expect(events).toHaveLength(7);
    expect(events[5]).toMatchObject({ action: 'install.finalize', outcome: 'succeeded' });
    expect(events[6]).toMatchObject({ step: 'cdn', outcome: 'refused' });
    expect(JSON.stringify(events)).not.toContain('db-secret-L569');
  });
});
