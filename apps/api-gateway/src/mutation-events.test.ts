/**
 * PRC-M600: committed gateway mutations reach the notification rule consumer; nothing is
 * emitted for reads, failed writes or unauthenticated requests, and subscribers never affect
 * the response.
 */
import {
  createNotificationRuleConsumer,
  InMemoryNotificationRepository,
  NotificationService,
} from '@proctira/backend-notification';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { entityTypeForPath } from './mutation-audit.js';
import {
  MutationEventBus,
  mutationEventFor,
  registerMutationEventHook,
  type MutationEvent,
} from './mutation-events.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STUDENT_ID = '44444444-4444-4444-8444-444444444444';
const USER = { tenantId: TENANT, sub: 'admin-1' };

async function appWith(bus: MutationEventBus, user: typeof USER | undefined = USER) {
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    (request as unknown as { user?: typeof USER }).user = user;
  });
  registerMutationEventHook(app, bus);
  app.post('/api/v1/students', async () => ({ id: STUDENT_ID }));
  app.patch('/api/v1/students/:id', async () => ({ id: STUDENT_ID }));
  app.post('/api/v1/students/fail', async (_request, reply) => reply.status(422).send({}));
  // Shape of an idempotency-plugin replay: the cached 201 with the replay header.
  app.post('/api/v1/students/replayed', async (_request, reply) =>
    reply.header('x-idempotency-replay', 'true').status(201).send({ id: STUDENT_ID }),
  );
  app.get('/api/v1/students', async () => []);
  await app.ready();
  return app;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('mutationEventFor (PRC-M600)', () => {
  it('maps methods to rule events and carries identifiers only', () => {
    expect(
      mutationEventFor('PATCH', `/api/v1/students/${STUDENT_ID}?x=1`, 200, { tenantId: TENANT }),
    ).toEqual({
      tenantId: TENANT,
      entityType: entityTypeForPath('/api/v1/students'),
      event: 'update',
      payload: {
        entityId: STUDENT_ID,
        entityType: entityTypeForPath('/api/v1/students'),
        method: 'PATCH',
        path: `/api/v1/students/${STUDENT_ID}`,
      },
    });
  });

  it('ignores reads, non-2xx, auth routes and requests without a tenant user', () => {
    expect(mutationEventFor('GET', '/api/v1/students', 200, USER)).toBeNull();
    expect(mutationEventFor('POST', '/api/v1/students', 422, USER)).toBeNull();
    expect(mutationEventFor('POST', '/api/v1/auth/login', 200, USER)).toBeNull();
    expect(mutationEventFor('POST', '/api/v1/students', 201, undefined)).toBeNull();
  });
});

describe('registerMutationEventHook (PRC-M600)', () => {
  it('emits one event per committed mutation, after the response', async () => {
    const bus = new MutationEventBus();
    const seen: MutationEvent[] = [];
    bus.subscribe(async (event) => {
      seen.push(event);
    });
    const app = await appWith(bus);
    await app.inject({ method: 'POST', url: '/api/v1/students' });
    await app.inject({ method: 'POST', url: '/api/v1/students/fail' });
    await app.inject({ method: 'GET', url: '/api/v1/students' });
    await settle();
    expect(seen.map((e) => e.event)).toEqual(['create']);
    await app.close();
  });

  it('an idempotency replay (x-idempotency-replay) emits no event', async () => {
    const bus = new MutationEventBus();
    const seen: MutationEvent[] = [];
    bus.subscribe(async (event) => {
      seen.push(event);
    });
    const app = await appWith(bus);
    const res = await app.inject({ method: 'POST', url: '/api/v1/students/replayed' });
    await settle();
    expect(res.statusCode).toBe(201);
    expect(seen).toEqual([]);
    await app.close();
  });
  it('a failing subscriber does not change the response', async () => {
    const bus = new MutationEventBus();
    bus.subscribe(async () => {
      throw new Error('boom');
    });
    const app = await appWith(bus);
    const res = await app.inject({ method: 'POST', url: '/api/v1/students' });
    await settle();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: STUDENT_ID });
    await app.close();
  });

  it('drives the notification rule engine for an allowed event', async () => {
    const repository = new InMemoryNotificationRepository();
    const recipient = '33333333-3333-4333-8333-333333333333';
    repository.seedUsers([{ id: recipient, roleIds: [], areaIds: [], institutionIds: [] }]);
    const service = new NotificationService(repository);
    const template = await service.createTemplate(TENANT, {
      name: 'New student',
      channel: 'in_app',
      body: 'Student {{entityId}} created',
      variables: ['entityId'],
    });
    const entityType = entityTypeForPath('/api/v1/students');
    await service.createRule(TENANT, {
      name: 'New student',
      entityType,
      event: 'create',
      conditions: {},
      templateId: template.id,
      channels: ['in_app'],
      recipientQuery: { userIds: [recipient] },
    });
    const consumer = createNotificationRuleConsumer({
      service,
      allowedEvents: new Set([`${entityType}:create`]),
    });
    const handled = vi.fn((event: MutationEvent) => consumer.handle(event));
    const bus = new MutationEventBus();
    bus.subscribe(handled);
    const app = await appWith(bus);
    await app.inject({ method: 'POST', url: '/api/v1/students' });
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    await handled.mock.results[0]!.value;
    const inbox = await repository.getUserNotifications(TENANT, recipient, {
      page: 1,
      pageSize: 10,
    });
    expect(inbox.data).toHaveLength(1);
    expect(inbox.data[0]!.variables['entityId']).toBe(STUDENT_ID);
    await app.close();
  });
});
