/**
 * AI test program t14 (mutation testing): kills surviving mutants in fees
 * money rules. Each case pins one rule the existing tests left unchecked:
 * refunds never exceed the amount paid, allocation and concession inputs fail
 * closed, bulk invoicing nets only approved concessions, instalments fall due
 * 30 days apart, credit notes / write-offs / scholarship netting refuse
 * non-positive amounts, and the dues report counts each status once.
 */
import { describe, expect, it } from 'vitest';

import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import {
  allocateByShares,
  allocateInstalments,
  assertRefundWithinPaid,
  concessionDiscountCents,
  remainingRefundableCents,
} from './instalment-schedule.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-0000000000f1';
const CLASS_ID = '00000000-0000-4000-8000-0000000000f2';
const S1 = '00000000-0000-4000-8000-0000000000a1';
const S2 = '00000000-0000-4000-8000-0000000000a2';
const S3 = '00000000-0000-4000-8000-0000000000a3';

describe('t14 instalment-schedule money rules', () => {
  it('refuses a refund that would take total refunds above the amount paid', () => {
    expect(() => assertRefundWithinPaid(10_000, 6_000, 4_000)).not.toThrow();
    expect(() => assertRefundWithinPaid(10_000, 6_000, 4_001)).toThrow(/cannot exceed amount paid/);
    expect(() => assertRefundWithinPaid(10_000, 0, 10_001)).toThrow(/cannot exceed amount paid/);
  });

  it.each([0, -1, 1.5])('refuses refund amount %d', (amount) => {
    expect(() => assertRefundWithinPaid(10_000, 0, amount)).toThrow(/positive integer/);
  });

  it('reports the remaining refundable amount, never below zero', () => {
    expect(remainingRefundableCents(10_000, 3_000)).toBe(7_000);
    expect(remainingRefundableCents(3_000, 10_000)).toBe(0);
  });

  it('allocates zero and refuses negative or fractional amounts and bad counts', () => {
    expect(allocateInstalments(0, 2)).toEqual([0, 0]);
    expect(allocateByShares(0, [1, 1])).toEqual([0, 0]);
    for (const fn of [
      () => allocateInstalments(-1, 2),
      () => allocateInstalments(1.5, 2),
      () => allocateByShares(-1, [1]),
      () => allocateByShares(1.5, [1]),
    ]) {
      expect(fn).toThrow(/non-negative integer/);
    }
    expect(() => allocateInstalments(100, 0)).toThrow(/>= 1/);
    expect(() => allocateByShares(100, [])).toThrow(/At least one/);
    expect(() => allocateByShares(100, [1, -1])).toThrow(/non-negative numbers/);
    expect(() => allocateByShares(100, [0, 0])).toThrow(/positive total/);
  });

  it('caps concessions at the structure amount and refuses bad inputs', () => {
    expect(concessionDiscountCents(50_000, { kind: 'amount', amountCents: 0 })).toBe(0);
    expect(concessionDiscountCents(50_000, { kind: 'amount', amountCents: 60_000 })).toBe(50_000);
    expect(() => concessionDiscountCents(50_000, { kind: 'amount', amountCents: -1 })).toThrow(
      /non-negative integer/,
    );
    expect(() => concessionDiscountCents(50_000, { kind: 'amount', amountCents: 1.5 })).toThrow(
      /non-negative integer/,
    );
    expect(() => concessionDiscountCents(50_000, { kind: 'percent', percent: 101 })).toThrow(
      /between 0 and 100/,
    );
  });
});

async function setup() {
  const repository = new InMemoryFeesRepository();
  const service = new FeesService(repository, new SandboxPaymentAdapter());
  repository.seedClassRoster(TENANT, { classId: CLASS_ID }, [S1, S2, S3]);
  const structure = await service.createFeeStructure(TENANT, 'staff', {
    name: 'Tuition',
    category: 'tuition',
    amountCents: 50_000,
  });
  return { repository, service, structure };
}

describe('t14 bulk invoicing with concessions', () => {
  it('nets only approved concessions, capped at the structure amount', async () => {
    const { service, structure } = await setup();
    const base = { structureId: structure.id, reason: 'merit' };
    await service.applyConcession(TENANT, 'staff', {
      ...base,
      studentId: S1,
      kind: 'percent',
      percent: 20,
      autoApprove: true,
    } as never);
    await service.applyConcession(TENANT, 'staff', {
      ...base,
      studentId: S2,
      kind: 'amount',
      amountCents: 10_000,
    } as never);
    await service.applyConcession(TENANT, 'staff', {
      ...base,
      studentId: S3,
      kind: 'amount',
      amountCents: 60_000,
      autoApprove: true,
    } as never);
    const preview = await service.previewBulkInvoice(TENANT, {
      structureId: structure.id,
      classId: CLASS_ID,
    });
    expect(preview.totalAmountCents).toBe(40_000 + 50_000 + 0);
    const res = await service.bulkInvoiceClass(TENANT, 'staff', {
      structureId: structure.id,
      classId: CLASS_ID,
    });
    const byStudent = Object.fromEntries(res.created.map((i) => [i.studentId, i.amountCents]));
    expect(byStudent).toEqual({ [S1]: 40_000, [S2]: 50_000, [S3]: 0 });
  });
});

describe('t14 instalment schedule generation', () => {
  it('falls due 30 days apart with default labels after the given ones', async () => {
    const { service, structure } = await setup();
    const rows = await service.generateInstalmentSchedule(TENANT, structure.id, {
      partCount: 3,
      labels: ['Term 1'],
    });
    expect(rows.map((r) => [r.sequence, r.amountCents, r.dueOffsetDays, r.label])).toEqual([
      [1, 16_667, 0, 'Term 1'],
      [2, 16_667, 30, 'Instalment 2'],
      [3, 16_666, 60, 'Instalment 3'],
    ]);
  });

  it('creates a split structure with instalments 30 days apart', async () => {
    const { repository, service } = await setup();
    const s = await service.createFeeStructure(TENANT, 'staff', {
      name: 'Split',
      category: 'tuition',
      amountCents: 30_000,
      partCount: 3,
    });
    const rows = await repository.listStructureInstalments(TENANT, s.id);
    expect(rows.map((r) => [r.sequence, r.amountCents, r.dueOffsetDays, r.label])).toEqual([
      [1, 10_000, 0, 'Instalment 1'],
      [2, 10_000, 30, 'Instalment 2'],
      [3, 10_000, 60, 'Instalment 3'],
    ]);
  });
});

describe('t14 adjustment guards', () => {
  it.each([0, -5, 2.5])(
    'refuses credit note, write-off and netting of %d cents',
    async (amount) => {
      const { service } = await setup();
      const invoice = await service.createInvoice(TENANT, 'staff', {
        studentId: S1,
        title: 'Term',
        amountCents: 10_000,
      } as never);
      const input = { invoiceId: invoice.id, amountCents: amount, reason: 'x' };
      await expect(service.issueCreditNote(TENANT, 'staff', input as never)).rejects.toThrow(
        /Credit note amountCents must be a positive integer/,
      );
      await expect(service.writeOffInvoice(TENANT, 'staff', input as never)).rejects.toThrow(
        /Write-off amountCents must be a positive integer/,
      );
      await expect(
        service.applyScholarshipNetting(TENANT, 'staff', {
          studentId: S1,
          disbursementId: 'd-1',
          amountCents: amount,
        }),
      ).rejects.toThrow(/Scholarship netting amountCents must be a positive integer/);
    },
  );

  it('refuses a credit note on a written-off invoice', async () => {
    const { service } = await setup();
    const invoice = await service.createInvoice(TENANT, 'staff', {
      studentId: S1,
      title: 'Term',
      amountCents: 10_000,
    } as never);
    await service.writeOffInvoice(TENANT, 'staff', {
      invoiceId: invoice.id,
      amountCents: 10_000,
      reason: 'uncollectable',
    } as never);
    await expect(
      service.issueCreditNote(TENANT, 'staff', {
        invoiceId: invoice.id,
        amountCents: 1_000,
        reason: 'goodwill',
      } as never),
    ).rejects.toThrow(/Cannot credit-note a written_off invoice/);
  });
});

describe('t14 dues report by status', () => {
  it('counts each invoice once under its status with its face amount', async () => {
    const { service } = await setup();
    for (const amountCents of [10_000, 5_000]) {
      await service.createInvoice(TENANT, 'staff', {
        studentId: S1,
        title: 'Term',
        amountCents,
      } as never);
    }
    // Live dues: a past asOf replays the receivable at that date (AIT-T06-006), and
    // these invoices are issued today, so they did not exist on any past date.
    const dues = await service.duesReport(TENANT);
    expect(dues.byStatus).toEqual([{ status: 'open', count: 2, amountCents: 15_000 }]);
  });
});
