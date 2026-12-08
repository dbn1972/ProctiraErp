/**
 * PRC-L260 (topic 12): the API refuses a bell schedule day pattern that is not comma-separated
 * ISO weekdays 1-7 (each once). Before, `1,2,9` or `mon-fri` was stored with the bad days
 * silently dropped.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InMemoryTimetableOpsStore } from './generation-store.js';
import { InMemoryTimetableRepository } from './in-memory-repository.js';
import { timetablePlugin } from './timetable-plugin.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INST = '22222222-2222-4222-8222-222222222222';
const TERM = '33333333-3333-4333-8333-333333333333';

let app: FastifyInstance;
beforeEach(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    (request as FastifyRequest & { tenantId?: string }).tenantId = TENANT;
    (request as FastifyRequest & { user: { id: string; roles: string[] } }).user = {
      id: 'actor-1',
      roles: ['admin'],
    };
  });
  await app.register(timetablePlugin, {
    repository: new InMemoryTimetableRepository(),
    opsStore: new InMemoryTimetableOpsStore(),
    prefix: '/timetable',
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

const create = (dayPattern?: string) =>
  app.inject({
    method: 'POST',
    url: '/timetable/bell-schedules',
    payload: {
      institutionId: INST,
      academicPeriodId: TERM,
      name: 'Regular',
      ...(dayPattern === undefined ? {} : { dayPattern }),
    },
  });

describe('PRC-L260 bell schedule day pattern', () => {
  it.each(['1,2,9', 'mon-fri', '1,1,2', '1,2,3,4,5,6,7,1', ''])(
    'refuses %j with 400',
    async (dayPattern) => {
      const res = await create(dayPattern);
      expect(res.statusCode).toBe(400);
    },
  );

  it('accepts a valid pattern and keeps the Mon-Fri default', async () => {
    const six = await create('1,2,3,4,5,6');
    expect(six.statusCode).toBe(201);
    expect(six.json()).toMatchObject({ dayPattern: '1,2,3,4,5,6' });
    const plain = await create();
    expect(plain.statusCode).toBe(201);
    expect(plain.json()).toMatchObject({ dayPattern: '1,2,3,4,5' });
  });
});
