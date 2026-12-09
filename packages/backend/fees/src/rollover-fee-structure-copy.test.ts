/**
 * AIT-T06-010: the rollover's fee-structure copy starts on the target year's first day
 * and points class-level structures at the target year's section of that class. Before,
 * cloneStructuresForPeriod kept last year's classId and passed no validFrom, so the copy
 * started on the run date (instalment due dates moved with it).
 */
import { describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const SOURCE = '00000000-0000-4000-8000-0000000000e1';
const TARGET = '00000000-0000-4000-8000-0000000000e2';
const CLASS_9B_OLD = '00000000-0000-4000-8000-0000000000c1';
const CLASS_9B_NEW = '00000000-0000-4000-8000-0000000000c2';
const CLASS_GONE = '00000000-0000-4000-8000-0000000000c9';

describe('AIT-T06-010 rollover fee-structure copy uses the target year', () => {
  it('copies validFrom = target start, maps the class, and skips unmapped class structures', async () => {
    const repository = new InMemoryFeesRepository();
    for (const id of [CLASS_9B_OLD, CLASS_9B_NEW, CLASS_GONE]) repository.seedClass(TENANT, id);
    const service = new FeesService(repository);
    const grade = await service.createFeeStructure(TENANT, 'bursar', {
      code: 'TUITION',
      name: 'Tuition',
      category: 'tuition',
      amountCents: 4_800_000,
      academicPeriodId: SOURCE,
      validFrom: '2026-04-01',
    });
    await service.generateInstalmentSchedule(TENANT, grade.id, {
      partCount: 2,
      dueOffsetDays: [9, 192],
    });
    await service.createFeeStructure(TENANT, 'bursar', {
      code: 'TUITION-9B',
      name: 'Tuition 9-B',
      category: 'tuition',
      amountCents: 500_000,
      academicPeriodId: SOURCE,
      classId: CLASS_9B_OLD,
      validFrom: '2026-04-01',
    });
    const gone = await service.createFeeStructure(TENANT, 'bursar', {
      code: 'LAB-9Z',
      name: 'Lab 9-Z',
      category: 'lab',
      amountCents: 100_000,
      academicPeriodId: SOURCE,
      classId: CLASS_GONE,
      validFrom: '2026-04-01',
    });
    const options = {
      targetStartDate: '2027-04-01',
      classIdMap: new Map([[CLASS_9B_OLD, CLASS_9B_NEW]]),
    };

    const preview = await service.cloneStructuresForPeriod(TENANT, 'bursar', SOURCE, TARGET, {
      ...options,
      dryRun: true,
    });
    expect(preview).toMatchObject({ cloned: 2, source: 3 });

    const result = await service.cloneStructuresForPeriod(
      TENANT,
      'bursar',
      SOURCE,
      TARGET,
      options,
    );
    expect(result.cloned).toBe(2);
    expect(result.skipped).toEqual([{ structureId: gone.id, code: 'LAB-9Z', classId: CLASS_GONE }]);
    const copies = (await service.listFeeStructures(TENANT)).filter(
      (s) => s.academicPeriodId === TARGET,
    );
    const byCode = new Map(copies.map((s) => [s.code, s]));
    expect(byCode.get('TUITION_R')).toMatchObject({ validFrom: '2027-04-01', classId: null });
    expect(byCode.get('TUITION-9B_R')).toMatchObject({
      validFrom: '2027-04-01',
      classId: CLASS_9B_NEW,
    });
    expect(byCode.has('LAB-9Z_R')).toBe(false);
    const instalments = await service.listInstalments(TENANT, byCode.get('TUITION_R')!.id);
    expect(instalments.map((i) => i.dueDate)).toEqual(['2027-04-10', '2027-10-10']);
  });

  it('keeps instalment days for structures that do not start on the period start', async () => {
    const repository = new InMemoryFeesRepository();
    const service = new FeesService(repository);
    // Term 2 starts mid-year; a structure created before the year starts falls due on day 1.
    const term2 = await service.createFeeStructure(TENANT, 'bursar', {
      code: 'TERM2',
      name: 'Term 2',
      category: 'tuition',
      amountCents: 2_400_000,
      academicPeriodId: SOURCE,
      validFrom: '2026-10-01',
    });
    await service.generateInstalmentSchedule(TENANT, term2.id, {
      partCount: 2,
      dueOffsetDays: [9, 101],
    });
    const early = await service.createFeeStructure(TENANT, 'bursar', {
      code: 'ADMISSION',
      name: 'Admission',
      category: 'admission',
      amountCents: 100_000,
      academicPeriodId: SOURCE,
      validFrom: '2026-03-15',
    });
    await service.generateInstalmentSchedule(TENANT, early.id, {
      partCount: 2,
      dueOffsetDays: [10, 27],
    });
    await service.cloneStructuresForPeriod(TENANT, 'bursar', SOURCE, TARGET, {
      sourceStartDate: '2026-04-01',
      targetStartDate: '2027-04-01',
    });
    const byCode = new Map(
      (await service.listFeeStructures(TENANT))
        .filter((s) => s.academicPeriodId === TARGET)
        .map((s) => [s.code, s]),
    );
    expect(byCode.get('TERM2_R')).toMatchObject({ validFrom: '2027-04-01' });
    const term2Dates = await service.listInstalments(TENANT, byCode.get('TERM2_R')!.id);
    expect(term2Dates.map((i) => i.dueDate)).toEqual(['2027-10-10', '2028-01-10']);
    // 2026-03-25 (before the year) lands on the target start; 2026-04-11 keeps its day.
    const earlyDates = await service.listInstalments(TENANT, byCode.get('ADMISSION_R')!.id);
    expect(earlyDates.map((i) => i.dueDate)).toEqual(['2027-04-01', '2027-04-11']);
  });
});
