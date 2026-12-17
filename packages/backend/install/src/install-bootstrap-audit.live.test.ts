/**
 * PRC-L569 — live proof of the install audit ledger (db/sql/373) under the runtime role.
 *
 * Before 373 there is no install_bootstrap_events table and no actor columns on
 * install_bootstrap_runs (RED: the plugin's events are never stored, the run has
 * no started_by). After: each configure attempt through the plugin's Postgres store
 * appends one event with actor, IP, User-Agent and outcome; the run records who
 * started it; the runtime role cannot UPDATE or DELETE an event (append-only).
 * No live suite finalizes a run (a completed run would lock later bootstraps).
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPlatformScope } from '@proctira/database';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { installPlugin } from './install-plugin';

const DATABASE_URL = process.env['DATABASE_URL']?.trim() ?? '';
if (!DATABASE_URL && (process.env['CI'] === 'true' || process.env['REQUIRE_LIVE_TESTS'] === '1')) {
  throw new Error('install-bootstrap-audit.live.test requires DATABASE_URL (no silent skip)');
}
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const UA = `L569-live/${randomUUID()}`;

describe.skipIf(!pool)('install audit ledger (live, PRC-L569)', () => {
  const db = pool!;

  it('stores one event per configure attempt and the run actor', async () => {
    const app = Fastify();
    await app.register(installPlugin, {
      pool: db,
      installToken: 'live-install-token-l569',
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    await app.ready();
    try {
      const headers = { 'x-install-token': 'live-install-token-l569', 'user-agent': UA };
      const cdn = await app.inject({
        method: 'POST',
        url: '/install/configure/cdn',
        headers,
        payload: { adapter: 'nginx', baseUrl: 'https://cdn.example.com', tenantAware: true },
      });
      expect(cdn.statusCode).toBe(200);
      const outOfOrder = await app.inject({
        method: 'POST',
        url: '/install/configure/storage',
        headers,
        payload: { adapter: 's3', bucket: 'files', region: 'ap-south-1' },
      });
      expect(outOfOrder.statusCode).not.toBe(200);
    } finally {
      await app.close();
    }

    const { rows } = await withPlatformScope(db, (client) =>
      client.query(
        `SELECT e.action, e.step, e.outcome, e.actor, e.ip, e.user_agent,
                r.started_by, r.started_user_agent
           FROM install_bootstrap_events e
           JOIN install_bootstrap_runs r ON r.id = e.run_id
          WHERE e.user_agent = $1
          ORDER BY e.created_at`,
        [UA],
      ),
    );
    expect(rows.map((r) => [r.action, r.step, r.outcome])).toEqual([
      ['install.configure', 'cdn', 'succeeded'],
      ['install.configure', 'storage', 'refused'],
    ]);
    for (const row of rows) {
      expect(row.actor).toMatch(/^install-token:[0-9a-f]{12}$/);
      expect(row.ip).toBe('127.0.0.1');
      expect(row.started_by).toBe(row.actor);
      expect(row.started_user_agent).toBe(UA);
    }
  });

  it('the runtime role cannot rewrite or delete an audit event', async () => {
    await expect(
      withPlatformScope(db, (client) =>
        client.query(`UPDATE install_bootstrap_events SET outcome = 'succeeded'`),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withPlatformScope(db, (client) => client.query(`DELETE FROM install_bootstrap_events`)),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
