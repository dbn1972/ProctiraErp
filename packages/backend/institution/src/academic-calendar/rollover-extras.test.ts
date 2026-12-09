import { describe, expect, it, vi } from 'vitest';
import { AcademicCalendarService } from './calendar-service.js';

describe('G-905 rollover extras', () => {
  it('passes dryRun into fee/timetable/LMS extras and records the run', async () => {
    const copyFeeStructures = vi.fn(async () => ({ cloned: 2, source: 3 }));
    const copyTimetable = vi.fn(async () => ({ sectionsCloned: 1, meetingsCloned: 4 }));
    const copyLmsAssignments = vi.fn(async () => ({ cloned: 5, source: 5 }));
    const recordRolloverRun = vi.fn(async () => undefined);

    const prisma = {
      academicPeriod: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === 'src') {
            return {
              id: 'src',
              tenantId: 't1',
              name: '2025-26',
              status: 'active',
              startDate: new Date('2025-04-01'),
              endDate: new Date('2026-03-31'),
            };
          }
          return {
            id: 'tgt',
            tenantId: 't1',
            name: '2026-27',
            status: 'planned',
            startDate: new Date('2026-04-01'),
            endDate: new Date('2027-03-31'),
          };
        }),
      },
      class: { findMany: vi.fn(async () => []) },
      enrollment: { findMany: vi.fn(async () => []) },
      grade: { findMany: vi.fn(async () => []) },
    };

    const service = new AcademicCalendarService({
      prisma: prisma as never,
      store: {
        listByPeriod: vi.fn(),
        create: vi.fn(),
        findById: vi.fn(),
        delete: vi.fn(),
      } as never,
      rolloverExtras: { copyFeeStructures, copyTimetable, copyLmsAssignments, recordRolloverRun },
    });

    const summary = await service.rollover(
      't1',
      'src',
      {
        targetPeriodId: 'tgt',
        dryRun: true,
        copyFeeStructures: true,
        copyTimetable: true,
        copyLmsAssignments: true,
        idempotencyKey: 'dry-run-key-01',
      },
      'user-1',
    );

    // AIT-T06-010: the copy also gets the source and target start dates and the class map.
    expect(copyFeeStructures).toHaveBeenCalledWith('t1', 'user-1', 'src', 'tgt', {
      dryRun: true,
      sourceStartDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      targetStartDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      classIdMap: expect.any(Map),
    });
    expect(copyTimetable).toHaveBeenCalledWith('t1', 'user-1', 'src', 'tgt', { dryRun: true });
    expect(copyLmsAssignments).toHaveBeenCalledWith('t1', 'user-1', 'src', 'tgt', {
      dryRun: true,
    });
    expect(summary.feeStructures).toEqual({ cloned: 2, source: 3 });
    expect(summary.timetable).toEqual({ sectionsCloned: 1, meetingsCloned: 4 });
    expect(summary.lmsAssignments).toEqual({ cloned: 5, source: 5 });
    expect(recordRolloverRun).toHaveBeenCalledOnce();
    expect(recordRolloverRun).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'user-1' }));
  });
});

describe('AIT-T06-009 rollover with copyTimetable on a clashing timetable', () => {
  it('a real run checks the timetable copy first and refuses before any write', async () => {
    const clash = Object.assign(new Error('TIMETABLE_CLASH: Cloned timetable clash (staff)'), {
      code: 'TIMETABLE_CLASH',
      statusCode: 409,
      conflicts: [{ reason: 'staff' }],
    });
    const copyTimetable = vi.fn(async () => {
      throw clash;
    });
    const recordRolloverRun = vi.fn(async () => undefined);
    const classCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'new-class',
      ...data,
    }));
    const enrollmentCreate = vi.fn();
    const prisma = {
      academicPeriod: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'src'
            ? {
                id: 'src',
                tenantId: 't1',
                name: '2025-26',
                status: 'active',
                startDate: new Date('2025-04-01'),
                endDate: new Date('2026-03-31'),
              }
            : {
                id: 'tgt',
                tenantId: 't1',
                name: '2026-27',
                status: 'planned',
                startDate: new Date('2026-04-01'),
                endDate: new Date('2027-03-31'),
              },
        ),
      },
      class: {
        findMany: vi.fn(async ({ where }: { where: { academicPeriodId: string } }) =>
          where.academicPeriodId === 'src'
            ? [
                {
                  id: 'c-src',
                  tenantId: 't1',
                  institutionId: 'i1',
                  gradeId: 'g1',
                  name: '7-B',
                  academicPeriodId: 'src',
                },
              ]
            : [],
        ),
        findFirst: vi.fn(async () => null),
        create: classCreate,
      },
      enrollment: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => null),
        create: enrollmentCreate,
        updateMany: vi.fn(),
      },
      grade: { findMany: vi.fn(async () => []) },
    };
    const service = new AcademicCalendarService({
      prisma: prisma as never,
      store: {} as never,
      rolloverExtras: { copyTimetable, recordRolloverRun },
    });

    await expect(
      service.rollover(
        't1',
        'src',
        { targetPeriodId: 'tgt', dryRun: false, copyTimetable: true },
        'u1',
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'TIMETABLE_CLASH' });
    expect(copyTimetable).toHaveBeenCalledWith('t1', 'u1', 'src', 'tgt', { dryRun: true });
    expect(classCreate).not.toHaveBeenCalled();
    expect(enrollmentCreate).not.toHaveBeenCalled();
    expect(recordRolloverRun).not.toHaveBeenCalled();
  });
});
describe('PRC-L320 rollover extras without a wired hook', () => {
  it('copyTimetable=true with no hook → 422 before any write', async () => {
    const create = vi.fn();
    const prisma = {
      academicPeriod: { findFirst: vi.fn() },
      class: { findMany: vi.fn(async () => [{ id: 'c' }]), create },
      enrollment: { findMany: vi.fn(async () => []) },
      grade: { findMany: vi.fn(async () => []) },
    };
    const recordRolloverRun = vi.fn(async () => undefined);
    const service = new AcademicCalendarService({
      prisma: prisma as never,
      store: {} as never,
      rolloverExtras: { recordRolloverRun },
    });
    await expect(
      service.rollover(
        't1',
        'src',
        { targetPeriodId: 'tgt', dryRun: false, copyTimetable: true },
        'u1',
      ),
    ).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining('copyTimetable') });
    expect(prisma.academicPeriod.findFirst).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(recordRolloverRun).not.toHaveBeenCalled();
  });
});
