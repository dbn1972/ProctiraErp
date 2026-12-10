/**
 * PRC-M626 — live proof of install_bootstrap_runs (db/sql/372) under the runtime role.
 *
 * Before 372 the table does not exist (RED: every store call fails with 42P01).
 * After: the Postgres store round-trips a redacted run with its secret references
 * under the platform scope; the table refuses a row carrying a plain password,
 * access key or URL credential (23514); a tenant-scoped session sees no rows.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant, withPlatformScope } from '@proctira/database';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgBootstrapStore } from './bootstrap-store';
import { installPlugin } from './install-plugin';
import type { BootstrapStep } from './types';

const DATABASE_URL = process.env['DATABASE_URL']?.trim() ?? '';
if (!DATABASE_URL && (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')) {
  throw new Error('install-bootstrap-store.live.test requires DATABASE_URL (no silent skip)');
}
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;

describe.skipIf(!pool)('install_bootstrap_runs (live, PRC-M626)', () => {
  const db = pool!;
  // install_bootstrap_runs is one global install: a 'completed' row locks every
  // later bootstrap. Only this suite writes the table; start and end empty.
  const clear = () =>
    withPlatformScope(db, (client) => client.query('DELETE FROM install_bootstrap_runs'));
  beforeAll(clear);
  afterAll(clear);

  async function rawInsert(adapterConfigs: unknown) {
    return withPlatformScope(db, (client) =>
      client.query(
        `INSERT INTO install_bootstrap_runs (id, status, adapter_configs)
         VALUES ($1, 'in_progress', $2::jsonb)`,
        [randomUUID(), JSON.stringify(adapterConfigs)],
      ),
    );
  }

  it('runs as the runtime role', async () => {
    const { rows } = await db.query('SELECT current_user AS u');
    expect((rows[0] as { u: string }).u).toBe('proctira_app');
  });

  it('the Postgres store round-trips a redacted run with its secret references', async () => {
    const store = createPgBootstrapStore(db);
    const id = randomUUID();
    await store.createRun({
      id,
      status: 'in_progress',
      completedSteps: [],
      adapterConfigs: {} as Record<BootstrapStep, unknown>,
      startedAt: new Date().toISOString(),
    });
    await store.updateRun(id, {
      completedSteps: ['cdn', 'database'],
      adapterConfigs: {
        database: { host: 'db.internal', username: 'admin', password: '[REDACTED]' },
      } as unknown as Record<BootstrapStep, unknown>,
      secretRefs: { 'database.password': 'vault://install/db' },
      status: 'failed',
      error: 'live test run',
    });
    const run = await store.getRun(id);
    expect(run).toMatchObject({
      id,
      status: 'failed',
      completedSteps: ['cdn', 'database'],
      secretRefs: { 'database.password': 'vault://install/db' },
      adapterConfigs: { database: { password: '[REDACTED]' } },
    });
    expect((await store.getLatestRun())?.id).toBeDefined();
  });

  it.each([
    ['database password', { database: { password: 'plain' } }],
    ['S3 access key', { storage: { accessKeyId: 'AKIA', secretAccessKey: '[REDACTED]' } }],
    ['S3 secret key', { storage: { secretAccessKey: 'plain' } }],
    ['nested SQS key', { queue: { sqs: { secretAccessKey: 'plain' } } }],
    ['queue URL password', { queue: { rabbitmq: { url: 'amqps://u:plain@mq.example.com' } } }],
  ])('refuses a row with a plain %s (23514)', async (_label, configs) => {
    await expect(rawInsert(configs)).rejects.toMatchObject({ code: '23514' });
  });

  it('accepts redacted secrets and credential-free URLs', async () => {
    await expect(
      rawInsert({
        cache: { password: '[REDACTED]' },
        queue: { rabbitmq: { url: 'amqps://u:[REDACTED]@mq.example.com' } },
        cdn: { baseUrl: 'https://cdn.example.com' },
      }),
    ).resolves.toBeTruthy();
  });

  it('the install plugin given a pool persists redacted runs to Postgres', async () => {
    const app = Fastify();
    await app.register(installPlugin, {
      pool: db,
      installToken: 'live-install-token-m626',
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    await app.ready();
    try {
      const headers = { 'x-install-token': 'live-install-token-m626' };
      const cdn = await app.inject({
        method: 'POST',
        url: '/install/configure/cdn',
        headers,
        payload: { adapter: 'nginx', baseUrl: 'https://cdn.example.com', tenantAware: true },
      });
      expect(cdn.statusCode).toBe(200);
      const database = await app.inject({
        method: 'POST',
        url: '/install/configure/database',
        headers,
        payload: {
          provider: 'postgresql',
          host: 'db.example.com',
          port: 5432,
          database: 'proctira',
          username: 'admin',
          password: 'live-plain-M626',
        },
      });
      expect(database.statusCode).toBe(200);
      const status = (await app.inject({ method: 'GET', url: '/install/status', headers })).json<{
        lastRunId: string;
      }>();
      const { rows } = await withPlatformScope(db, (client) =>
        client.query(
          `SELECT adapter_configs::text AS c FROM install_bootstrap_runs WHERE id = $1`,
          [status.lastRunId],
        ),
      );
      expect(rows).toHaveLength(1);
      const stored = (rows[0] as { c: string }).c;
      expect(stored).not.toContain('live-plain-M626');
      expect(stored).toContain('[REDACTED]');
    } finally {
      await app.close();
    }
  });

  it('a tenant-scoped session sees no install runs (platform scope only)', async () => {
    const { rows } = await withPgTenant(db, randomUUID(), (client) =>
      client.query('SELECT count(*)::int AS n FROM install_bootstrap_runs'),
    );
    expect((rows[0] as { n: number }).n).toBe(0);
  });
});
