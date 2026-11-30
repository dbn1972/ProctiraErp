/**
 * UATENV-D42 — live PostgreSQL proof that `PgOutboxStore.enqueue` works through
 * a client that binds every parameter as `text`.
 *
 * The examination document repository passes a Prisma transaction client
 * (`$executeRawUnsafe`) to `enqueue`. Prisma binds JS strings as `text`, so an
 * uncast `$1` into the uuid `id` column failed on UAT with 42804 and
 * `POST /examinations/{id}/documents/generate` answered 500. The client below
 * models that binding by casting every placeholder to `text`.
 *
 * Skipped unless OUTBOX_LIVE_DATABASE_URL (or DATABASE_URL) is set, matching the
 * other *.live.test.ts files in this package. The insert runs inside a
 * transaction that is rolled back, so it leaves no rows behind.
 */
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgOutboxStore } from '../pg-outbox-store.js';
import type { OutboxQueryable } from '../types.js';

const CONNECTION = process.env['OUTBOX_LIVE_DATABASE_URL'] ?? process.env['DATABASE_URL'] ?? '';
const describeLive = CONNECTION ? describe : describe.skip;

const TENANT = '33333333-3333-4333-8333-333333333d39';
const ENTRY_ID = '44444444-0000-4000-8000-00000000d039';

/** Binds every parameter as `text`, as Prisma `$executeRawUnsafe` does for strings. */
function textBoundClient(client: PoolClient): OutboxQueryable {
  return {
    async query(text: string, values: unknown[] = []) {
      const result = await client.query(text.replace(/\$(\d+)/g, '($$$1::text)'), values);
      return { rows: result.rows, rowCount: result.rowCount };
    },
  };
}

describeLive('PgOutboxStore enqueue with text-bound parameters, live (UATENV-D42)', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: CONNECTION, max: 2 });
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it('inserts the outbox row when the caller binds uuid and timestamp values as text', async () => {
    const store = new PgOutboxStore(pool, 60_000);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // transactional_outbox_tenant_fk needs the tenant row; it is rolled back too.
      await client.query(`SELECT set_config('app.platform_admin', '1', true)`);
      await client.query(
        `INSERT INTO tenants (id, name, slug) VALUES ($1, 'outbox-d42-probe', 'outbox-d42-probe')
         ON CONFLICT (id) DO NOTHING`,
        [TENANT],
      );
      await client.query(`SELECT set_config('app.platform_admin', '', true)`);
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.current_tenant_id', $1, true)`,
        [TENANT],
      );
      await store.enqueue(
        {
          id: ENTRY_ID,
          tenantId: TENANT,
          aggregateType: 'examination_document_job',
          aggregateId: 'job-d39',
          eventType: 'examination.documents.generate',
          payload: { probe: true },
        },
        textBoundClient(client),
      );
      const { rows } = await client.query<{ tenant_id: string; status: string }>(
        `SELECT tenant_id::text AS tenant_id, status FROM transactional_outbox WHERE id = $1`,
        [ENTRY_ID],
      );
      expect(rows).toEqual([{ tenant_id: TENANT, status: 'pending' }]);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});
