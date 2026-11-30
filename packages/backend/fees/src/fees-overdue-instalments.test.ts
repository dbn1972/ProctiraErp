/**
 * AIT-T06-004 / AIT-T06-005 / AIT-T06-006: the dues report and the overdue feed follow
 * the instalment schedule, the school's (tenant) day and the ledger "as of" a date.
 *
 *  - T06-004: only instalments past their due date (minus payments) are overdue; before,
 *    the whole outstanding balance was overdue once the first instalment fell due.
 *  - T06-005: a fee due on a date can be paid all that local day (IST here); before, it
 *    was overdue from 05:30 IST (00:00 UTC) on the due date.
 *  - T06-006: a report as of a past date reads the same after later payments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const PAYS_ON_TIME = '00000000-0000-4000-8000-0000000000a1';
const PAYS_NOTHING = '00000000-0000-4000-8000-0000000000a2';
const FACE = 4_800_000;
const PART = 1_200_000;

/** IST wall-clock instant (UTC+05:30). */
const ist = (date: string, hh: number, mm = 0) =>
  new Date(
    Date.parse(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`) -
      330 * 60_000,
  );

describe('AIT-T06-004/005/006 overdue follows the instalment schedule and the tenant day', () => {
  let service: FeesService;
  const invoiceOf = new Map<string, string>();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('2027-04-02', 10));
    service = new FeesService(new InMemoryFeesRepository(), undefined, {
      timeZone: async () => 'Asia/Kolkata',
    });
    // Rs 48,000 in four instalments due 2027-04-10, 07-10, 10-10 and 2028-02-29.
    const structure = await service.createFeeStructure(TENANT, 'bursar', {
      name: 'Tuition',
      category: 'tuition',
      amountCents: FACE,
      validFrom: '2027-04-01',
    });
    await service.generateInstalmentSchedule(TENANT, structure.id, {
      partCount: 4,
      dueOffsetDays: [9, 100, 192, 334],
    });
    const { created } = await service.bulkInvoiceClass(TENANT, 'bursar', {
      structureId: structure.id,
      studentIds: [PAYS_ON_TIME, PAYS_NOTHING],
    });
    for (const inv of created) invoiceOf.set(inv.studentId, inv.id);
    vi.setSystemTime(ist('2027-04-10', 11));
    await service.recordPayment(TENANT, 'bursar', {
      invoiceId: invoiceOf.get(PAYS_ON_TIME)!,
      method: 'cash',
      amountCents: PART,
      idempotencyKey: 'first-instalment',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('T06-004: a parent who paid the due instalment is not overdue; an unpaid one owes that instalment only', async () => {
    const asOf = ist('2027-04-30', 18);
    const report = await service.duesReport(TENANT, asOf);
    expect(report.overdue.map((r) => r.invoiceId)).toEqual([invoiceOf.get(PAYS_NOTHING)]);
    expect(report.overdue[0]).toMatchObject({ overdueCents: PART, overdueDays: 20 });
    const row = report.byClass[0]!;
    expect(row).toMatchObject({ overdueCount: 1, overdueCents: PART, openCount: 2 });
    const feed = await service.listOverdueForReminder(TENANT, asOf);
    expect(feed.map((r) => r.invoiceId)).toEqual([invoiceOf.get(PAYS_NOTHING)]);
    expect(feed[0]).toMatchObject({ overdueCents: PART, amountCents: FACE });
  });

  it('T06-005: not overdue during the due day in IST, overdue from the next IST day', async () => {
    const morning = await service.listOverdueForReminder(TENANT, ist('2027-04-10', 6));
    expect(morning).toEqual([]);
    expect((await service.duesReport(TENANT, ist('2027-04-10', 23, 59))).overdue).toEqual([]);
    const next = await service.listOverdueForReminder(TENANT, ist('2027-04-11', 0, 15));
    expect(next.map((r) => r.invoiceId)).toEqual([invoiceOf.get(PAYS_NOTHING)]);
    expect(next[0]!.overdueDays).toBe(1);
  });

  it('T06-005: asOf=YYYY-MM-DD is the start of that day in the tenant zone', async () => {
    expect((await service.resolveAsOf(TENANT, '2027-05-01')).toISOString()).toBe(
      '2027-04-30T18:30:00.000Z',
    );
    expect((await service.resolveAsOf(TENANT, '2027-05-01T10:00:00.000Z')).toISOString()).toBe(
      '2027-05-01T10:00:00.000Z',
    );
  });

  it('T06-006: a dues report as of a past date does not change after later payments', async () => {
    vi.setSystemTime(ist('2027-04-30', 23));
    const asOf = ist('2027-05-01', 0); // start of 1 May in IST
    const atMonthEnd = await service.duesReport(TENANT, asOf);
    vi.setSystemTime(ist('2027-06-15', 12));
    await service.recordPayment(TENANT, 'bursar', {
      invoiceId: invoiceOf.get(PAYS_NOTHING)!,
      method: 'cash',
      amountCents: FACE,
      idempotencyKey: 'late-full',
    });
    const replayed = await service.duesReport(TENANT, asOf);
    expect(replayed.byClass).toEqual(atMonthEnd.byClass);
    expect(replayed.overdue).toEqual(atMonthEnd.overdue);
    expect(replayed.byClass[0]).toMatchObject({
      openCount: 2,
      openCents: FACE - PART + FACE,
      overdueCount: 1,
      overdueCents: PART,
    });
  });
});
