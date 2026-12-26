/**
 * PRC-L302 — gateway wiring: the mounted ETL service must write pipeline create/update/delete
 * audit events to the keyed `audit_log_entries` chain (`domainAuditSink('etl')`), not only to
 * the service's default log-sink line.
 *
 * Failing-first: on origin/main 5d891bf2 the gateway mounts `etlPlugin` without `auditSink`, so
 * none of these requests appends an `etl.*` audit row.
 *
 * Runs the real `buildApp` (JWT auth, tenant hook, domain mount). DATABASE_URL stays unset so
 * the pipeline store is in-memory; only `getSharedPgPool` is replaced with a recording fake
 * pool, as in report-audit-wiring.test.ts.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { authHeaders, createTestConfig, TEST_TENANT_ID } from './__tests__/gateway-test-kit.js';

delete process.env['DATABASE_URL'];

interface RecordedQuery {
  sql: string;
  values: unknown[];
}

const recorded: RecordedQuery[] = [];

function fakeClient() {
  return {
    query: async (sql: string, values: unknown[] = []) => {
      recorded.push({ sql, values });
      if (sql.includes('FROM audit_chain_lock_head(')) {
        return { rows: [{ head_seq: 0, head_hash: null }] };
      }
      if (sql.includes('FROM audit_chain_append(')) {
        return { rows: [{ chain_seq: 1, prev_hash: null }] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
}
const fakePool = { connect: async () => fakeClient(), query: fakeClient().query };

// Only the gateway's durable domain audit writer (domain-audit-sink.ts) sees the fake pool.
vi.mock('@proctira/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/database')>();
  return {
    ...actual,
    getSharedPgPool: () => (new Error().stack?.includes('domain-audit-sink') ? fakePool : null),
  };
});

const { buildApp } = await import('./app.js');

interface EtlAuditRow {
  tenantId: unknown;
  entityType: unknown;
  entityId: unknown;
  operation: unknown;
  userId: unknown;
  metadata: Record<string, unknown>;
  raw: string;
}

/** `audit_chain_append(tenant, id, entity_type, entity_id, operation, user_id, user_name, …)`. */
function etlAuditRows(): EtlAuditRow[] {
  return recorded
    .filter((q) => q.sql.includes('FROM audit_chain_append('))
    .map((q) => ({
      tenantId: q.values[0],
      entityType: q.values[2],
      entityId: q.values[3],
      operation: q.values[4],
      userId: q.values[5],
      metadata: JSON.parse(String(q.values[11] ?? '{}')) as Record<string, unknown>,
      raw: JSON.stringify(q.values),
    }))
    .filter((row) => String(row.metadata.regulated ?? '').startsWith('etl.'));
}

const ADMIN = { sub: 'etl-admin-a', roles: ['admin'] };

const PIPELINE_BODY = {
  name: 'Nightly roster',
  description: 'CSV to warehouse',
  source: { type: 'csv', fileContent: 'name,age\nJohn,30', hasHeader: true },
  destination: {
    type: 'rest_api',
    url: 'https://1.1.1.1/ingest',
    authType: 'bearer',
    authConfig: { token: 'etl-connector-password' },
  },
  fieldMappings: [{ sourceField: 'name', destinationField: 'full_name' }],
};

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ config: createTestConfig() });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

afterEach(() => {
  recorded.length = 0;
});

describe('PRC-L302 ETL durable audit (gateway mount)', () => {
  it('create, update and delete each append one etl.* row for the verified tenant and actor', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/pipelines',
      headers: authHeaders(app, ADMIN),
      payload: PIPELINE_BODY,
    });
    expect(created.statusCode).toBe(201);
    const pipelineId = (created.json() as { id: string }).id;

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/v1/pipelines/${pipelineId}`,
      headers: authHeaders(app, ADMIN),
      payload: { name: 'Nightly roster v2' },
    });
    expect(updated.statusCode).toBe(200);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/v1/pipelines/${pipelineId}`,
      headers: authHeaders(app, ADMIN),
    });
    expect(deleted.statusCode).toBeLessThan(300);

    const rows = etlAuditRows();
    expect(rows.map((row) => [row.metadata.regulated, row.operation])).toEqual([
      ['etl.pipeline.create', 'CREATE'],
      ['etl.pipeline.update', 'UPDATE'],
      ['etl.pipeline.delete', 'DELETE'],
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        tenantId: TEST_TENANT_ID,
        entityType: 'etl_pipeline',
        entityId: pipelineId,
        userId: ADMIN.sub,
      });
      // Never connector config or credentials.
      expect(row.raw).not.toContain('etl-connector-password');
      expect(row.raw).not.toContain('1.1.1.1');
    }
  });
});
