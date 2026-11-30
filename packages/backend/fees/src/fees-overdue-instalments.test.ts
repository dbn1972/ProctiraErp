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
  let repository: InMemoryFeesRepository;
  const invoiceOf = new Map<string, string>();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('2027-04-02', 10));
    repository = new InMemoryFeesRepository();
    service = new FeesService(repository, undefined, {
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

  it('T06-004: an explicit later dueAt holds every instalment until that day', async () => {
    // A mid-year admission billed on 15 October, due 31 October: the April, July and
    // October instalments of the structure are not overdue before the school's date.
    vi.setSystemTime(ist('2027-10-15', 10));
    const structureId = (await service.listFeeStructures(TENANT))[0]!.id;
    const LATE_JOINER = '00000000-0000-4000-8000-0000000000a3';
    const { created } = await service.bulkInvoiceClass(TENANT, 'bursar', {
      structureId,
      studentIds: [LATE_JOINER],
      dueAt: '2027-10-31',
    });
    const late = created[0]!.id;
    const has = (rows: Array<{ invoiceId: string }>) => rows.some((r) => r.invoiceId === late);
    for (const at of [ist('2027-10-15', 10), ist('2027-10-31', 23, 59)]) {
      expect(has(await service.listOverdueForReminder(TENANT, at))).toBe(false);
      expect(has((await service.duesReport(TENANT, at)).overdue)).toBe(false);
    }
    const next = await service.listOverdueForReminder(TENANT, ist('2027-11-01', 9));
    expect(next.find((r) => r.invoiceId === late)).toMatchObject({
      overdueCents: 3 * PART,
      overdueDays: 1,
    });
    const report = await service.duesReport(TENANT, ist('2027-11-01', 9));
    expect(report.overdue.find((r) => r.invoiceId === late)).toMatchObject({
      overdueCents: 3 * PART,
      overdueDays: 1,
    });
  });

  it('T06-005: a date-time dueAt is read on the tenant calendar', async () => {
    vi.setSystemTime(ist('2027-06-20', 10));
    const invoice = await service.createInvoice(TENANT, 'bursar', {
      studentId: '00000000-0000-4000-8000-0000000000a4',
      title: 'Bus fee',
      amountCents: 500_000,
      dueAt: '2027-07-01T00:00:00+05:30',
    });
    const has = (rows: Array<{ invoiceId: string }>) =>
      rows.some((r) => r.invoiceId === invoice.id);
    expect(has(await service.listOverdueForReminder(TENANT, ist('2027-07-01', 10)))).toBe(false);
    expect(has((await service.duesReport(TENANT, ist('2027-07-01', 10))).overdue)).toBe(false);
    expect(has(await service.listOverdueForReminder(TENANT, ist('2027-07-02', 10)))).toBe(true);
  });

  it('a structure invoice with no due date is overdue in neither the report nor the feed', async () => {
    const id = invoiceOf.get(PAYS_NOTHING)!;
    const stored = await repository.findInvoiceById(id, TENANT);
    stored!.dueAt = null; // legacy row with no due date
    const asOf = ist('2027-04-30', 18);
    expect((await service.duesReport(TENANT, asOf)).overdue.map((r) => r.invoiceId)).not.toContain(
      id,
    );
    expect(
      (await service.listOverdueForReminder(TENANT, asOf)).map((r) => r.invoiceId),
    ).not.toContain(id);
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
