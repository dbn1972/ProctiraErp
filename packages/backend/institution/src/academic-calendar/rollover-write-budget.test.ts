/**
 * PRT-T10-6: the rollover write transactions ran with Prisma's default
 * interactive-transaction timeout (5 s) and issued two statements per promoted
 * enrolment (findFirst + create). On a slow Postgres the 1,170-enrolment
 * rollover of the t06 leg failed with 500 "Transaction not found". The writes
 * must carry an explicit timeout sized for the largest tenant and be set-based,
 * so the statement count does not grow with the number of enrolments.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { AcademicPeriodService } from '../academic-period/academic-period-service.js';
import { createInMemoryAcademicsPrisma } from '../education/in-memory-prisma-lite.js';
import { InMemoryCalendarStore } from './calendar-store.js';
import { AcademicCalendarService } from './calendar-service.js';

const TENANT_ID = 't1';
const PRISMA_DEFAULT_TIMEOUT_MS = 5_000;

type TxOptions = { timeout?: number; maxWait?: number; isolationLevel?: string };

/** Wraps `$transaction` to record its options and count model calls on `tx`. */
function instrument(prisma: Record<string, unknown>) {
  const transactions: Array<{ options: TxOptions | undefined; statements: number }> = [];
  const inner = prisma['$transaction'] as (
    fn: (tx: unknown) => Promise<unknown>,
    options?: TxOptions,
  ) => Promise<unknown>;
  prisma['$transaction'] = async (fn: (tx: unknown) => Promise<unknown>, options?: TxOptions) => {
    const record = { options, statements: 0 };
    transactions.push(record);
    return inner(async (tx) => {
      const counted = new Proxy(tx as Record<string, unknown>, {
        get(target, model) {
          const delegate = Reflect.get(target, model) as unknown;
          if (typeof model !== 'string' || model.startsWith('$') || !delegate) return delegate;
          return new Proxy(delegate as Record<string, unknown>, {
            get(d, op) {
              const member = Reflect.get(d, op) as unknown;
              if (typeof member !== 'function') return member;
              return (...args: unknown[]) => {
                record.statements += 1;
                return (member as (...a: unknown[]) => unknown).apply(d, args);
              };
            },
          });
        },
      });
      return fn(counted);
    }, options);
  };
  return transactions;
}

describe('PRT-T10-6 rollover write budget', () => {
  it('runs the writes with an explicit timeout and a statement count independent of enrolment count', async () => {
    const prisma = createInMemoryAcademicsPrisma();
    const transactions = instrument(prisma as unknown as Record<string, unknown>);
    const db = prisma as unknown as Record<
      string,
      { create: (a: { data: Record<string, unknown> }) => Promise<{ id: string }> }
    >;
    const periodService = new AcademicPeriodService({ prisma: prisma as never });
    const calendarService = new AcademicCalendarService({
      prisma: prisma as never,
      store: new InMemoryCalendarStore(),
    });
    const institutionId = randomUUID();
    const source = await periodService.create(TENANT_ID, {
      name: 'Source Year',
      code: 'SRC',
      startDate: '2027-04-01',
      endDate: '2028-03-31',
    });
    const target = await periodService.create(TENANT_ID, {
      name: 'Target Year',
      code: 'TGT',
      startDate: '2028-04-01',
      endDate: '2029-03-31',
    });
    const g1 = await db['grade']!.create({
      data: { tenantId: TENANT_ID, name: 'Grade 1', code: 'G1', order: 1 },
    });
    const g2 = await db['grade']!.create({
      data: { tenantId: TENANT_ID, name: 'Grade 2', code: 'G2', order: 2 },
    });
    const sections = new Map<string, string>();
    for (const [grade, name] of [
      [g1.id, '1-A'],
      [g2.id, '2-A'],
    ] as const) {
      const c = await db['class']!.create({
        data: {
          tenantId: TENANT_ID,
          institutionId,
          gradeId: grade,
          academicPeriodId: source.id,
          name,
        },
      });
      sections.set(grade, c.id);
    }
    const PROMOTE = 1_000;
    const GRADUATE = 200;
    for (let i = 0; i < PROMOTE + GRADUATE; i += 1) {
      const gradeId = i < PROMOTE ? g1.id : g2.id;
      await db['enrollment']!.create({
        data: {
          tenantId: TENANT_ID,
          studentId: randomUUID(),
          institutionId,
          gradeId,
          classId: sections.get(gradeId),
          academicPeriodId: source.id,
          status: 'ENROLLED',
          enrolledAt: new Date('2027-04-01'),
        },
      });
    }

    const summary = await calendarService.rollover(
      TENANT_ID,
      source.id,
      { targetPeriodId: target.id, dryRun: false, promoteEnrollments: true },
      'actor-1',
    );

    expect(summary.enrollments.promoted).toBe(PROMOTE);
    expect(summary.enrollments.graduating).toBe(GRADUATE);
    const targetRows = await (
      prisma as unknown as {
        enrollment: { findMany: (a: unknown) => Promise<Array<{ gradeId: string }>> };
      }
    ).enrollment.findMany({ where: { tenantId: TENANT_ID, academicPeriodId: target.id } });
    expect(targetRows).toHaveLength(PROMOTE);
    expect(targetRows.every((r) => r.gradeId === g2.id)).toBe(true);
    const graduated = await (
      prisma as unknown as { enrollment: { count: (a: unknown) => Promise<number> } }
    ).enrollment.count({
      where: { tenantId: TENANT_ID, academicPeriodId: source.id, status: 'GRADUATED' },
    });
    expect(graduated).toBe(GRADUATE);

    expect(transactions.length).toBeGreaterThanOrEqual(2);
    for (const tx of transactions) {
      expect.soft(tx.options?.isolationLevel).toBe('Serializable');
      expect
        .soft(tx.options?.timeout ?? PRISMA_DEFAULT_TIMEOUT_MS)
        .toBeGreaterThan(PRISMA_DEFAULT_TIMEOUT_MS);
      expect.soft(tx.options?.maxWait).toBeDefined();
    }
    // Set-based writes: a handful of chunked statements, not 2 per enrolment.
    const enrollmentTx = transactions[transactions.length - 1]!;
    expect.soft(enrollmentTx.statements).toBeLessThanOrEqual(10);
  });
});
