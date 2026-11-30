/**
 * PRC-L122 — unit tests for AcademicPeriodService against the in-memory
 * academics Prisma shim:
 *  - overlapping academic-year windows are rejected on create
 *  - archiving a year cascades archive to its still-active child terms
 */
import { describe, expect, it } from 'vitest';

import { ConflictError, ValidationError } from '@proctira/common';

import { AcademicPeriodService } from './academic-period-service.js';
import { createInMemoryAcademicsPrisma } from '../education/in-memory-prisma-lite.js';

describe('PRC-L122 academic year overlap + archive cascade', () => {
  it('rejects a new academic year whose window overlaps an existing year', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    await service.create('t1', {
      name: 'AY 2025',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });

    await expect(
      service.create('t1', {
        name: 'AY 2025-26',
        code: 'AY2526',
        startDate: '2025-06-01',
        endDate: '2026-05-31',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('allows a new academic year whose window does not overlap an existing year', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    await service.create('t1', {
      name: 'AY 2025',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });

    const next = await service.create('t1', {
      name: 'AY 2026',
      code: 'AY26',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    expect(next.code).toBe('AY26');
  });

  it('does not reject overlap against years in a different tenant', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    await service.create('t1', {
      name: 'AY 2025',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });

    const next = await service.create('t2', {
      name: 'AY 2025 (tenant 2)',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
    expect(next.code).toBe('AY25');
  });

  it('cascades archive to a still-active child term when its year is archived', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    const year = await service.create('t1', {
      name: 'AY 2025',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
    const term = await service.create('t1', {
      name: 'Term 1',
      code: 'AY25-T1',
      kind: 'term',
      parentId: year.id,
      startDate: '2025-01-01',
      endDate: '2025-06-30',
    });
    expect(term.status).toBe('active');

    await service.update('t1', year.id, { status: 'archived' });

    const archivedTerm = await service.getById('t1', term.id);
    expect(archivedTerm.status).toBe('archived');
  });

  it('leaves an already-archived child term untouched (idempotent) when its year is archived', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    const year = await service.create('t1', {
      name: 'AY 2025',
      code: 'AY25',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
    const term = await service.create('t1', {
      name: 'Term 1',
      code: 'AY25-T1',
      kind: 'term',
      parentId: year.id,
      startDate: '2025-01-01',
      endDate: '2025-06-30',
      status: 'archived',
    });
    expect(term.status).toBe('archived');

    await service.update('t1', year.id, { status: 'archived' });

    const stillArchivedTerm = await service.getById('t1', term.id);
    expect(stillArchivedTerm.status).toBe('archived');
  });
});

// AIT-T06-002: `format: 'date'` is not enforced, and `new Date('2028-02-30')`
// rolls over to 1 March. The service refuses dates that do not exist.
describe('AIT-T06-002 impossible calendar dates', () => {
  async function yearFixture() {
    const prisma = createInMemoryAcademicsPrisma();
    const service = new AcademicPeriodService({ prisma: prisma as never });
    const year = await service.create('t1', {
      name: 'AY 2027-28',
      code: 'AY2728',
      startDate: '2027-04-01',
      endDate: '2028-03-31',
    });
    return { prisma, service, year };
  }

  it('refuses a quarter ending on 30 February with 400 and stores nothing', async () => {
    const { prisma, service, year } = await yearFixture();
    const refusal = await service
      .create('t1', {
        name: 'Q4',
        code: 'Q4-2728',
        kind: 'quarter',
        parentId: year.id,
        startDate: '2028-01-01',
        endDate: '2028-02-30',
      })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ValidationError);
    expect(refusal).toMatchObject({ statusCode: 400 });
    expect((refusal as ValidationError).errors).toEqual([
      expect.objectContaining({ field: 'endDate', rule: 'calendarDate' }),
    ]);
    const rows = await prisma.academicPeriod.findMany({ where: { tenantId: 't1' } });
    expect(rows.map((r: { code: string }) => r.code)).toEqual(['AY2728']);
  });

  it('accepts the leap day 2028-02-29', async () => {
    const { service, year } = await yearFixture();
    const quarter = await service.create('t1', {
      name: 'Q4',
      code: 'Q4-2728',
      kind: 'quarter',
      parentId: year.id,
      startDate: '2028-01-01',
      endDate: '2028-02-29',
    });
    expect(quarter.endDate.toISOString().slice(0, 10)).toBe('2028-02-29');
  });

  it('refuses a malformed or impossible start date on create and supersede', async () => {
    const { service, year } = await yearFixture();
    await expect(
      service.create('t1', {
        name: 'AY 2029',
        code: 'AY29',
        startDate: '2029-13-01',
        endDate: '2029-12-31',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      service.supersede('t1', year.id, {
        name: 'AY 2028-29',
        code: 'AY2728',
        startDate: '2028-04-31',
        endDate: '2029-03-31',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses an impossible date on update before the immutability rule', async () => {
    const { service, year } = await yearFixture();
    await expect(service.update('t1', year.id, { endDate: '2028-02-30' })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});
