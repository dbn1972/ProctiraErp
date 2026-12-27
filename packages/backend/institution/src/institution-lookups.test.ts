/**
 * PRC-M290 / PRC-M155 (owner decision 2026-11-21): type, sector and ownership
 * are catalogue UUIDs (db/sql/381). The service rejects ids outside the
 * catalogue with a 400 naming each field, and GET /institutions/lookups serves
 * the catalogue grouped for the form.
 */
import { ValidationError } from '@proctira/common';
import Fastify from 'fastify';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryInstitutionRepository } from './in-memory-repository.js';
import { InstitutionService } from './institution-service.js';
import { DEFAULT_INSTITUTION_LOOKUPS } from './lookup-catalogue.js';
import { registerInstitutionRoutes } from './routes.js';

const TENANT_ID = uuid();
const PRIMARY = '00000000-0000-4000-8000-000000000010';
const PRIVATE_SECTOR = '00000000-0000-4000-8000-000000000021';
const PRIVATE_OWNERSHIP = '00000000-0000-4000-8000-000000000031';
const PUBLIC_SECTOR = '00000000-0000-4000-8000-000000000020';

function createInput(overrides: Record<string, string> = {}) {
  return {
    name: `Lookup School ${uuid().slice(0, 8)}`,
    code: `LK-${uuid().slice(0, 8)}`,
    areaId: uuid(),
    typeId: PRIMARY,
    sectorId: PRIVATE_SECTOR,
    ownershipId: PRIVATE_OWNERSHIP,
    ...overrides,
  };
}

describe('institution lookup catalogue (PRC-M290)', () => {
  let repository: InMemoryInstitutionRepository;
  let service: InstitutionService;

  beforeEach(() => {
    repository = new InMemoryInstitutionRepository();
    repository.enforceLookupCatalogue();
    service = new InstitutionService(repository);
  });

  it('creates an institution with catalogue ids', async () => {
    const created = await service.create(TENANT_ID, createInput());
    expect(created.typeId).toBe(PRIMARY);
    expect(created.sectorId).toBe(PRIVATE_SECTOR);
    expect(created.ownershipId).toBe(PRIVATE_OWNERSHIP);
  });

  it('rejects ids outside the catalogue with a 400 naming each field, and stores nothing', async () => {
    const error = await service
      .create(TENANT_ID, createInput({ typeId: uuid(), ownershipId: uuid() }))
      .catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.statusCode).toBe(400);
    expect(error.errors.map((e: { field: string }) => e.field)).toEqual(['typeId', 'ownershipId']);
    const listed = await service.list(TENANT_ID, {}, { page: 1, pageSize: 20 });
    expect(listed.data).toHaveLength(0);
  });

  it('rejects a catalogue id of the wrong kind (a sector id as the type)', async () => {
    await expect(
      service.create(TENANT_ID, createInput({ typeId: PRIVATE_SECTOR })),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('checks only changed fields on update: a changed unknown sector is a 400, re-sending the stored value is not', async () => {
    const created = await service.create(TENANT_ID, createInput());

    await expect(
      service.update(TENANT_ID, created.id, { sectorId: uuid() }),
    ).rejects.toBeInstanceOf(ValidationError);

    const resent = await service.update(TENANT_ID, created.id, {
      name: 'Renamed',
      typeId: created.typeId,
    });
    expect(resent.name).toBe('Renamed');

    const changed = await service.update(TENANT_ID, created.id, { sectorId: PUBLIC_SECTOR });
    expect(changed.sectorId).toBe(PUBLIC_SECTOR);
  });

  it('GET /institutions/lookups returns the catalogue grouped by kind', async () => {
    const app = Fastify({ logger: false });
    app.decorateRequest('tenantId', '');
    app.addHook('onRequest', async (request) => {
      (request as { tenantId?: string }).tenantId = TENANT_ID;
    });
    await registerInstitutionRoutes(app, { institutionService: service });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/institutions/lookups' });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as Record<string, Array<{ id: string; code: string; name: string }>>;
      expect(body['types']?.map((t) => t.code)).toEqual([
        'pre_primary',
        'primary',
        'secondary',
        'senior_secondary',
        'school',
        'university',
      ]);
      expect(body['sectors']?.map((t) => t.name)).toEqual([
        'Public',
        'Government',
        'Private',
        'Faith-based',
      ]);
      expect(body['ownerships']?.map((t) => t.id)).toEqual(
        DEFAULT_INSTITUTION_LOOKUPS.filter((e) => e.kind === 'ownership').map((e) => e.id),
      );
    } finally {
      await app.close();
    }
  });
});
