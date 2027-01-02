/**
 * PRT-T10-2 / AIT-T08-007: a retry with the same Idempotency-Key after the gateway's Redis
 * record was lost (5xx after commit, or a Redis restart) created a second circular. The
 * circular row now carries the principal-scoped key, unique per tenant, written in the same
 * transaction as the circular and its acks.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { type CircularRecord, InMemoryCircularStore } from './circular-store.js';
import { registerCircularRoutes } from './circulars-routes.js';
import { CircularsService } from './circulars-service.js';

const TENANT_ID = randomUUID();

/**
 * Postgres JSONB does not keep insertion order: it sorts object keys by length, then
 * bytewise, so comms_circulars.audience_json reads back as {ids, type, recipientIds}.
 * This store returns keyed lookups the way PgCircularStore does.
 */
class JsonbOrderCircularStore extends InMemoryCircularStore {
  missNextLookup = false;

  override async findCircularByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CircularRecord | null> {
    if (this.missNextLookup) {
      this.missNextLookup = false;
      return null;
    }
    const row = await super.findCircularByIdempotencyKey(tenantId, idempotencyKey);
    if (!row) return null;
    const keys = Object.keys(row.audienceJson).sort(
      (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0),
    );
    row.audienceJson = Object.fromEntries(keys.map((k) => [k, row.audienceJson[k]]));
    return row;
  }
}

async function buildApp(store: InMemoryCircularStore) {
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as FastifyRequest & { tenantId: string }).tenantId = TENANT_ID;
    (request as FastifyRequest & { user?: { sub: string; roles: string[] } }).user = {
      sub: String(request.headers['x-test-sub'] ?? 'comms-staff'),
      roles: ['communications_officer'],
    };
  });
  await registerCircularRoutes(app, { circularsService: new CircularsService(store) });
  await app.ready();
  return app;
}

const post = (app: FastifyInstance, key: string, payload: object, sub = 'comms-staff') =>
  app.inject({
    method: 'POST',
    url: '/communication/circulars',
    headers: { 'idempotency-key': key, 'x-test-sub': sub },
    payload,
  });

describe('PRT-T10-2 durable circular idempotency', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('a retry with the same Idempotency-Key returns the stored circular and stores it once', async () => {
    const store = new InMemoryCircularStore();
    app = await buildApp(store);
    const body = { title: 'aitest-t08-marker-00012', body: 'drill', audienceType: 'all' };
    const first = await post(app, 'aitest-t08-marker-00012', body);
    expect(first.statusCode).toBe(201);
    const retry = await post(app, 'aitest-t08-marker-00012', body);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    const stored = (await store.listCirculars(TENANT_ID)).filter(
      (c) => c.title === 'aitest-t08-marker-00012',
    );
    expect(stored).toHaveLength(1);
  });

  it('refuses the same key with a different body (422) and writes nothing', async () => {
    const store = new InMemoryCircularStore();
    app = await buildApp(store);
    await post(app, 'k-reuse', { title: 'Holiday', body: 'a', audienceType: 'all' });
    const reused = await post(app, 'k-reuse', { title: 'Holiday', body: 'b', audienceType: 'all' });
    expect(reused.statusCode).toBe(422);
    expect(await store.listCirculars(TENANT_ID)).toHaveLength(1);
  });

  it('replays when the stored audience_json comes back in jsonb key order (T10-R2)', async () => {
    const store = new JsonbOrderCircularStore();
    app = await buildApp(store);
    const body = {
      title: 'Jsonb order',
      body: 'x',
      audienceType: 'roles',
      audienceIds: ['teacher', 'accountant'],
      recipientIds: ['g-1', 'g-2'],
      requiresAck: true,
    };
    const first = await post(app, 'jsonb-key', body);
    expect(first.statusCode).toBe(201);
    const retry = await post(app, 'jsonb-key', body);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    expect(await store.listCirculars(TENANT_ID)).toHaveLength(1);
  });

  it('returns the concurrent winner (23505) stored in jsonb key order (T10-R2)', async () => {
    const store = new JsonbOrderCircularStore();
    app = await buildApp(store);
    const body = { title: 'Race', body: 'x', audienceType: 'all' };
    const first = await post(app, 'race-key', body);
    expect(first.statusCode).toBe(201);
    // The second request's pre-insert lookup misses (the winner had not committed yet), so
    // its insert hits the unique key and it must replay the winner.
    store.missNextLookup = true;
    const loser = await post(app, 'race-key', body);
    expect(loser.statusCode).toBe(201);
    expect(loser.json().id).toBe(first.json().id);
    expect(await store.listCirculars(TENANT_ID)).toHaveLength(1);
  });

  it('still refuses a different audience under the same key (T10-R2)', async () => {
    const store = new JsonbOrderCircularStore();
    app = await buildApp(store);
    const body = { title: 'Aud', body: 'x', audienceType: 'roles', audienceIds: ['teacher'] };
    await post(app, 'aud-key', body);
    const reused = await post(app, 'aud-key', { ...body, audienceIds: ['accountant'] });
    expect(reused.statusCode).toBe(422);
    expect(await store.listCirculars(TENANT_ID)).toHaveLength(1);
  });

  it('scopes the key to the caller: another user with the same key gets its own circular', async () => {
    const store = new InMemoryCircularStore();
    app = await buildApp(store);
    const body = { title: 'Shared key', body: 'x', audienceType: 'all' };
    const a = await post(app, 'same-key', body, 'comms-staff');
    const b = await post(app, 'same-key', body, 'comms-staff-2');
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a.json().id);
  });
});
