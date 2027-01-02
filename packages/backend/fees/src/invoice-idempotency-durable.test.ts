/**
 * PRT-T10-2 / AIT-T08-007: the gateway idempotency record lives in Redis. A 5xx after the
 * invoice committed (lock released, nothing cached) or a Redis restart leaves no record, so a
 * retry with the same Idempotency-Key created a second invoice. The invoice row now carries
 * the (principal-scoped) key, unique per tenant, written in the same transaction.
 *
 * These tests run the fees routes with no gateway idempotency plugin, which is the state a
 * retry sees after the Redis record is lost.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { feesPlugin } from './fees-plugin.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000091';

async function buildApp(repository: InMemoryFeesRepository) {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    const r = request as { tenantId?: string; user?: { sub?: string; roles?: unknown } };
    r.tenantId = TENANT;
    r.user = { sub: String(request.headers['x-test-sub'] ?? 'bursar-1'), roles: ['bursar'] };
  });
  await app.register(feesPlugin, { repository, prefix: '/fees' });
  await app.ready();
  return app;
}

const post = (app: FastifyInstance, key: string, payload: object, sub = 'bursar-1') =>
  app.inject({
    method: 'POST',
    url: '/fees/invoices',
    headers: { 'idempotency-key': key, 'x-test-sub': sub },
    payload,
  });

describe('PRT-T10-2 durable invoice idempotency', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('a retry with the same Idempotency-Key returns the stored invoice and stores it once', async () => {
    const repository = new InMemoryFeesRepository();
    app = await buildApp(repository);
    const body = { studentId: STUDENT, title: 'aitest-t08-marker-00078', amountCents: 100 };
    const first = await post(app, 'aitest-t08-marker-00078', body);
    expect(first.statusCode).toBe(201);
    const retry = await post(app, 'aitest-t08-marker-00078', body);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    const stored = (await repository.listInvoicesForTenant(TENANT)).filter(
      (i) => i.title === 'aitest-t08-marker-00078',
    );
    expect(stored).toHaveLength(1);
  });

  it('refuses the same key with a different body (422) and writes nothing', async () => {
    const repository = new InMemoryFeesRepository();
    app = await buildApp(repository);
    await post(app, 'k-reuse', { studentId: STUDENT, title: 'Term 1', amountCents: 100 });
    const reused = await post(app, 'k-reuse', {
      studentId: STUDENT,
      title: 'Term 1',
      amountCents: 999,
    });
    expect(reused.statusCode).toBe(422);
    expect(await repository.listInvoicesForTenant(TENANT)).toHaveLength(1);
  });

  it('scopes the key to the caller: another user with the same key gets its own invoice', async () => {
    const repository = new InMemoryFeesRepository();
    app = await buildApp(repository);
    const body = { studentId: STUDENT, title: 'Shared key', amountCents: 100 };
    const a = await post(app, 'same-key', body, 'bursar-1');
    const b = await post(app, 'same-key', body, 'bursar-2');
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a.json().id);
  });
});
