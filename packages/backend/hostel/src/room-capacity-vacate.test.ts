/**
 * PRC-M277 (DR39): room capacity is enforced and checkout (vacate) frees the bed.
 *
 * Before the fix a room with capacity 1 and two beds took two active students, and an
 * active assignment could never be ended, so its bed stayed unavailable forever.
 */
import { randomUUID } from 'node:crypto';

import { ConflictError, NotFoundError } from '@proctira/common';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { hostelPlugin } from './hostel-plugin.js';

import { HostelService } from './hostel-service.js';
import { InMemoryHostelRepository } from './in-memory-repository.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440077';

async function seedRoom(service: HostelService, capacity: number, beds: number) {
  const hostel = await service.createHostel(TENANT, {
    name: 'South',
    code: `SH-${randomUUID().slice(0, 8)}`,
  });
  const block = await service.createBlock(TENANT, { hostelId: hostel.id, name: 'B', floor: 1 });
  const room = await service.createRoom(TENANT, {
    blockId: block.id,
    roomNumber: '201',
    capacity,
  });
  const created = [];
  for (let i = 0; i < beds; i += 1) {
    created.push(await service.createBed(TENANT, { roomId: room.id, bedLabel: `B${i}` }));
  }
  return { room, beds: created };
}

describe('PRC-M277 room capacity and vacate', () => {
  it('refuses an active assignment once the room is at capacity', async () => {
    const service = new HostelService(new InMemoryHostelRepository());
    const { beds } = await seedRoom(service, 1, 2);
    await service.createAssignment(TENANT, {
      studentId: randomUUID(),
      bedId: beds[0]!.id,
      startDate: '2026-09-01',
    });
    await expect(
      service.createAssignment(TENANT, {
        studentId: randomUUID(),
        bedId: beds[1]!.id,
        startDate: '2026-09-01',
      }),
    ).rejects.toThrow(ConflictError);
    expect((await service.listBeds(TENANT))[1]!.isAvailable).toBe(true);
  });

  it('vacating ends the assignment and frees the bed for the next student', async () => {
    const service = new HostelService(new InMemoryHostelRepository());
    const { beds } = await seedRoom(service, 1, 1);
    const first = await service.createAssignment(TENANT, {
      studentId: randomUUID(),
      bedId: beds[0]!.id,
      startDate: '2026-09-01',
    });

    const vacated = await service.vacateAssignment(TENANT, first.id, { endDate: '2026-12-20' });
    expect(vacated).toMatchObject({ id: first.id, isActive: false, endDate: '2026-12-20' });
    expect((await service.listBeds(TENANT))[0]!.isAvailable).toBe(true);

    // Capacity is free again too.
    await expect(
      service.createAssignment(TENANT, {
        studentId: randomUUID(),
        bedId: beds[0]!.id,
        startDate: '2027-01-05',
      }),
    ).resolves.toMatchObject({ isActive: true });
  });

  it('refuses vacating twice and an unknown assignment', async () => {
    const service = new HostelService(new InMemoryHostelRepository());
    const { beds } = await seedRoom(service, 2, 1);
    const assignment = await service.createAssignment(TENANT, {
      studentId: randomUUID(),
      bedId: beds[0]!.id,
      startDate: '2026-09-01',
    });
    await service.vacateAssignment(TENANT, assignment.id, { endDate: '2026-10-01' });
    await expect(
      service.vacateAssignment(TENANT, assignment.id, { endDate: '2026-10-02' }),
    ).rejects.toThrow(ConflictError);
    await expect(
      service.vacateAssignment(TENANT, randomUUID(), { endDate: '2026-10-02' }),
    ).rejects.toThrow(NotFoundError);
  });

  it('refuses an end date before the start date', async () => {
    const service = new HostelService(new InMemoryHostelRepository());
    const { beds } = await seedRoom(service, 1, 1);
    const assignment = await service.createAssignment(TENANT, {
      studentId: randomUUID(),
      bedId: beds[0]!.id,
      startDate: '2026-09-01',
    });
    await expect(
      service.vacateAssignment(TENANT, assignment.id, { endDate: '2026-08-31' }),
    ).rejects.toThrow('end date');
  });

  it('POST /hostel/assignments/:id/vacate frees the bed (200), then 409 on a repeat', async () => {
    const repository = new InMemoryHostelRepository();
    const service = new HostelService(repository);
    const { beds } = await seedRoom(service, 1, 1);
    const assignment = await service.createAssignment(TENANT, {
      studentId: randomUUID(),
      bedId: beds[0]!.id,
      startDate: '2026-09-01',
    });
    const app = Fastify({ logger: false });
    app.decorateRequest('tenantId', '');
    app.addHook('onRequest', async (request) => {
      (request as { tenantId: string; user?: { roles: string[] } }).tenantId = TENANT;
      (request as { tenantId: string; user?: { roles: string[] } }).user = { roles: ['warden'] };
    });
    await app.register(hostelPlugin, { repository });
    await app.ready();

    const url = `/hostel/assignments/${assignment.id}/vacate`;
    const first = await app.inject({ method: 'POST', url, payload: { endDate: '2026-12-20' } });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ isActive: false, endDate: '2026-12-20' });
    expect((await service.listBeds(TENANT))[0]!.isAvailable).toBe(true);
    const again = await app.inject({ method: 'POST', url, payload: {} });
    expect(again.statusCode).toBe(409);
    await app.close();
  });
});
