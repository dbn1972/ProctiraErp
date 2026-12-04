/**
 * G-809 board summary — live Postgres scope proof.
 *
 * The fee rollup previously summed `parent_fee_payments` with no institution
 * predicate. Because `boards.tenant_id` permits several boards per tenant, every
 * board was shown the whole tenant's collections, including other boards'.
 *
 * A single-board or single-school fixture cannot detect that: an unscoped SUM and
 * a correctly scoped one are identical when N=1. This suite therefore builds TWO
 * boards in ONE tenant, with two schools under board A and one under board B, and
 * asserts each board sees only its own money.
 *
 * Skips when DATABASE_URL is unset; the live gate provides it.
 */
import { randomUUID } from 'node:crypto';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getBoardSummary } from './board-summary.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeLive = DATABASE_URL ? describe : describe.skip;

const TENANT = randomUUID();
const BOARD_A = randomUUID();
const BOARD_B = randomUUID();
const SCHOOL_A1 = randomUUID();
const SCHOOL_A2 = randomUUID();
const SCHOOL_B1 = randomUUID();

/**
 * Board A collects 10000 + 20000 and refunds 4000 (PRC-M465: net 26000; a rejected 9000
 * refund does not count). Board B collects 70000. Tenant-wide gross is 100000.
 */
const REFUND_A = 4_000;
const EXPECTED_A = 30_000 - REFUND_A;
const EXPECTED_B = 70_000;
const TENANT_WIDE = 100_000;

/** PRC-M008: attendance dates are tenant-calendar days in this zone. */
const ZONE = 'Asia/Kolkata';
const NOW = new Date();
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(NOW);
const day = (offset: number) => {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const summaryOptions = { timeZone: async () => ZONE, now: () => NOW };

describeLive('G-809 board summary fee scope (live Postgres)', () => {
  beforeAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) throw new Error('shared pg pool unavailable');

    const area = randomUUID();
    const grade = randomUUID();
    const period = randomUUID();
    const classes = [randomUUID(), randomUUID(), randomUUID()];
    const students = [randomUUID(), randomUUID(), randomUUID()];
    const invoices = [randomUUID(), randomUUID(), randomUUID()];
    const schools = [SCHOOL_A1, SCHOOL_A2, SCHOOL_B1];
    const amounts = [10_000, 20_000, 70_000];

    // `tenants` is platform-scoped and RLS refuses a tenant-bound insert, so use
    // the shared fixture helper rather than hand-rolling a platform scope.
    await ensurePgTestTenant(pool, TENANT);

    await withPgTenant(pool, TENANT, async (tx) => {
      await tx.query(
        `INSERT INTO geographic_areas (id, tenant_id, name, code, level, path, lft, rgt)
         VALUES ($1, $2, 'Fee scope area', $3, 1, 'fee-scope', 1, 2)`,
        [area, TENANT, `FS-${TENANT.slice(0, 6)}`],
      );
      await tx.query(
        `INSERT INTO grades (id, tenant_id, name, code, "order")
         VALUES ($1, $2, 'Grade 5', $3, 5)`,
        [grade, TENANT, `G5-${TENANT.slice(0, 6)}`],
      );
      await tx.query(
        `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date, valid_from, valid_to)
         VALUES ($1, $2, 'FY scope', $3,
                 current_date - 200, current_date + 100, current_date - 200, current_date + 100)`,
        [period, TENANT, `FY-${TENANT.slice(0, 6)}`],
      );
      await tx.query(
        `INSERT INTO boards (id, tenant_id, name, code, type, status)
         VALUES ($1, $3, 'Board A', $4, 'STATE', 'active'),
                ($2, $3, 'Board B', $5, 'STATE', 'active')`,
        [BOARD_A, BOARD_B, TENANT, `BA-${TENANT.slice(0, 6)}`, `BB-${TENANT.slice(0, 6)}`],
      );

      const recorder = randomUUID();
      const extraClass = randomUUID();
      const mark = (student: string, school: string, klass: string, date: string, status: string) =>
        tx.query(
          `INSERT INTO student_attendance
             (id, tenant_id, student_id, institution_id, class_id, academic_period_id, date,
              status, recorded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)`,
          [randomUUID(), TENANT, student, school, klass, period, date, status, recorder],
        );

      for (let i = 0; i < 3; i += 1) {
        const board = i < 2 ? BOARD_A : BOARD_B;
        await tx.query(
          `INSERT INTO institutions
             (id, tenant_id, name, code, board_id, area_id, type, sector, ownership, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'school', 'private', 'private', 'active')`,
          [schools[i], TENANT, `School ${i}`, `SC${i}-${TENANT.slice(0, 6)}`, board, area],
        );
        await tx.query(
          `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
           VALUES ($1, $2, $3, $4, $5, $6, 40)`,
          [classes[i], TENANT, schools[i], grade, period, `C${i}`],
        );
        await tx.query(
          `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender)
           VALUES ($1, $2, 'Stu', $3, '2012-01-01', 'other')`,
          [students[i], TENANT, `S${i}`],
        );
        // enrollments_enrolled_requires_class: ENROLLED rows must carry a class.
        await tx.query(
          `INSERT INTO enrollments
             (id, tenant_id, student_id, institution_id, grade_id, class_id,
              academic_period_id, status, enrolled_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENROLLED', now() - interval '60 days')`,
          [randomUUID(), TENANT, students[i], schools[i], grade, classes[i], period],
        );
        await tx.query(
          `INSERT INTO parent_fee_invoices (id, tenant_id, student_id, title, amount_cents, status)
           VALUES ($1, $2, $3, $4, $5, 'paid')`,
          [invoices[i], TENANT, students[i], `Term ${i}`, amounts[i]],
        );
        await tx.query(
          `INSERT INTO parent_fee_payments
             (id, tenant_id, invoice_id, payer_user_id, amount_cents, method, status, paid_at)
           VALUES ($1, $2, $3, $4, $5, 'sandbox', 'succeeded', now() - interval '10 days')`,
          [randomUUID(), TENANT, invoices[i], `payer-${i}`, amounts[i]],
        );
      }

      // PRC-M008 fixture. Board A, student 0: yesterday PRESENT in one class and ABSENT in
      // another (one day, credit 0.5), two days ago EXCUSED (not counted), three days ago
      // ABSENT, four days ago LATE (attended), forty days ago ABSENT (outside the 30-day
      // window). Board B, student 2: yesterday PRESENT.
      await tx.query(
        `INSERT INTO classes (id, tenant_id, institution_id, grade_id, academic_period_id, name, capacity)
         VALUES ($1, $2, $3, $4, $5, 'C0-extra', 40)`,
        [extraClass, TENANT, SCHOOL_A1, grade, period],
      );
      await mark(students[0]!, SCHOOL_A1, classes[0]!, day(-1), 'PRESENT');
      await mark(students[0]!, SCHOOL_A1, extraClass, day(-1), 'ABSENT');
      await mark(students[0]!, SCHOOL_A1, classes[0]!, day(-2), 'EXCUSED');
      await mark(students[0]!, SCHOOL_A1, classes[0]!, day(-3), 'ABSENT');
      await mark(students[0]!, SCHOOL_A1, classes[0]!, day(-4), 'LATE');
      await mark(students[0]!, SCHOOL_A1, classes[0]!, day(-40), 'ABSENT');
      await mark(students[2]!, SCHOOL_B1, classes[2]!, day(-1), 'PRESENT');

      // PRC-M465 fixture.
      // Refunds: a posted 4000 refund on board A's first invoice, a rejected 9000 one on its
      // second (not counted).
      // A posted refund must carry its fee ledger journal (db/sql/321).
      const refundJournal = randomUUID();
      await tx.query(
        `INSERT INTO fee_ledger_entries (tenant_id, journal_id, invoice_id, account, side, amount_cents, currency)
         VALUES ($1, $2, $3, 'fee_revenue', 'debit', $4, 'INR'),
                ($1, $2, $3, 'cash', 'credit', $4, 'INR')`,
        [TENANT, refundJournal, invoices[0], REFUND_A],
      );
      await tx.query(
        `INSERT INTO fee_refunds (id, tenant_id, invoice_id, amount_cents, reason, status, journal_id)
         VALUES ($1, $2, $3, $4, 'overpaid', 'posted', $5),
                ($6, $2, $7, 9000, 'duplicate request', 'rejected', NULL)`,
        [randomUUID(), TENANT, invoices[0], REFUND_A, refundJournal, randomUUID(), invoices[1]],
      );
      // Enrolment: a withdrawn student at school A2 is not current enrolment.
      const leaver = randomUUID();
      await tx.query(
        `INSERT INTO students (id, tenant_id, first_name, last_name, date_of_birth, gender)
         VALUES ($1, $2, 'Stu', 'Leaver', '2012-01-01', 'other')`,
        [leaver, TENANT],
      );
      await tx.query(
        `INSERT INTO enrollments
           (id, tenant_id, student_id, institution_id, grade_id, academic_period_id, status,
            enrolled_at, exited_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'WITHDRAWN', now() - interval '90 days',
                 now() - interval '30 days')`,
        [randomUUID(), TENANT, leaver, SCHOOL_A2, grade, period],
      );
      // LMS mastery: board A's student 0.4 (school set), board B's student 0.8 with no
      // institution (attributed through the student's enrolment, not to every board).
      const skill = randomUUID();
      await tx.query(
        `INSERT INTO lms_skills (id, tenant_id, scope, board_id, code, name, subject)
         VALUES ($1, $2, 'board', $3, $4, 'Fractions', 'Maths')`,
        [skill, TENANT, BOARD_A, `SK-${TENANT.slice(0, 6)}`],
      );
      await tx.query(
        `INSERT INTO lms_skill_mastery (id, tenant_id, student_id, skill_id, institution_id, mastery)
         VALUES ($1, $2, $3, $4, $5, 0.4),
                ($6, $2, $7, $4, NULL, 0.8)`,
        [randomUUID(), TENANT, students[0], skill, SCHOOL_A1, randomUUID(), students[2]],
      );
    });
  });

  afterAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) return;
    // Best-effort teardown. TENANT is unique per run, so anything left behind is
    // tenant-isolated and cannot affect another suite or another assertion.
    //
    // Two rows deliberately resist deletion and that is correct behaviour, not a
    // defect to work around:
    //   - enrollment_history is written by a trigger and holds an FK to enrollments
    //   - it is append-only, with SELECT-only grants for proctira_app, so the app
    //     role cannot DELETE from it at all (42501)
    // Attempting to force either would mean asking for privileges the runtime is
    // deliberately denied, so the parent rows are simply left in place.
    await withPgTenant(pool, TENANT, async (tx) => {
      const attempt = async (sql: string, params: unknown[]) => {
        try {
          await tx.query(sql, params);
        } catch {
          // append-only or FK-protected; see note above
        }
      };
      await attempt(`DELETE FROM student_attendance WHERE tenant_id = $1`, [TENANT]);
      await attempt(`DELETE FROM fee_refunds WHERE tenant_id = $1`, [TENANT]);
      await attempt(`DELETE FROM lms_skill_mastery WHERE tenant_id = $1`, [TENANT]);
      await attempt(`DELETE FROM lms_skills WHERE tenant_id = $1`, [TENANT]);
      await attempt(
        `DELETE FROM parent_fee_payments WHERE invoice_id IN
           (SELECT id FROM parent_fee_invoices WHERE tenant_id = $1)`,
        [TENANT],
      );
      for (const t of [
        'parent_fee_invoices',
        'classes',
        'students',
        'institutions',
        'boards',
        'academic_periods',
        'grades',
        'geographic_areas',
      ]) {
        await attempt(`DELETE FROM ${t} WHERE tenant_id = $1`, [TENANT]);
      }
    });
  });

  it('attributes each payment to the board that owns the school', async () => {
    const a = await getBoardSummary(BOARD_A, TENANT, {});
    const b = await getBoardSummary(BOARD_B, TENANT, {});

    expect(a.feesCollectedCents).toBe(EXPECTED_A);
    expect(b.feesCollectedCents).toBe(EXPECTED_B);

    // The defect returned the tenant-wide total to both boards. Assert explicitly
    // so a regression reproduces as this message rather than a bare mismatch.
    expect(a.feesCollectedCents).not.toBe(TENANT_WIDE);
    expect(b.feesCollectedCents).not.toBe(TENANT_WIDE);
    expect(a.feesCollectedCents + b.feesCollectedCents).toBe(TENANT_WIDE - REFUND_A);
  });

  it('counts only its own schools', async () => {
    const a = await getBoardSummary(BOARD_A, TENANT, {});
    const b = await getBoardSummary(BOARD_B, TENANT, {});
    expect(a.schools).toBe(2);
    expect(b.schools).toBe(1);
    expect(a.schoolsBreakdown.map((s) => s.institutionId).sort()).toEqual(
      [SCHOOL_A1, SCHOOL_A2].sort(),
    );
    expect(b.schoolsBreakdown.map((s) => s.institutionId)).toEqual([SCHOOL_B1]);
  });

  it('returns zero rather than the tenant total for a board with no schools', async () => {
    const summary = await getBoardSummary(randomUUID(), TENANT, {});
    expect(summary.schools).toBe(0);
    expect(summary.feesCollectedCents).toBe(0);
    expect(summary.feesCollectedCents).not.toBe(TENANT_WIDE);
  });

  it('PRC-M008: rates attendance by day, without excused days, over the tenant 30-day window', async () => {
    const a = await getBoardSummary(BOARD_A, TENANT, summaryOptions);
    const b = await getBoardSummary(BOARD_B, TENANT, summaryOptions);
    // 0.5 (split day) + 0 (absent) + 1 (late) over 3 counted days. The old all-time,
    // per-row rule gave 2 present-like of 6 rows = 33.33.
    expect(a.attendancePercent).toBe(50);
    expect(b.attendancePercent).toBe(100);
  });

  it('PRC-M465: enrolment counts current students only; LMS mastery is board-scoped and separate', async () => {
    const a = await getBoardSummary(BOARD_A, TENANT, summaryOptions);
    const b = await getBoardSummary(BOARD_B, TENANT, summaryOptions);
    // The withdrawn student at school A2 is not counted (before: 3).
    expect(a.enrolment).toBe(2);
    expect(b.enrolment).toBe(1);
    expect(a.schoolsBreakdown.find((s) => s.institutionId === SCHOOL_A2)?.enrolment).toBe(1);
    // Mastery is its own field, per board. Before: both boards read 60 as "completion".
    expect(a.lmsMasteryPercent).toBe(40);
    expect(b.lmsMasteryPercent).toBe(80);
    expect(a.lmsCompletionPercent).toBeNull();
    expect(b.lmsCompletionPercent).toBeNull();
  });
});
