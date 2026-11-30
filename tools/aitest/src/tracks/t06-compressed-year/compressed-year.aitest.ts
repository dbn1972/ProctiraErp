/**
 * t06 compressed academic year (live, weekly).
 *
 * The gateway runs with clock-preload.mjs, so its JavaScript clock follows
 * <projectDir>/clock.json. The suite walks one academic year (AITEST_YEAR,
 * default 2027-28, which contains 29 February 2028) day by day in simulated
 * time, in tenant S (Sunrise):
 *   setup         clock probe, tenant-zone and IST boundary cases, the new year,
 *                 terms, a quarter ending on the leap day, the calendar
 *   rollover:in   seeded year -> simulated year (promotion, graduation, fee
 *                 structures), timetable copy at the boundary
 *   boundary      00:15 IST on 1 April: attendance on day one of the new year
 *   months        attendance on every school day for 3 sampled sections,
 *                 holiday probes, fee payments (early, on time, late, never),
 *                 reminders, exams; checks at every month, term and year end
 *   rollover:out  simulated year -> next year, TC for leavers, clean start
 * AITEST_T06_SPAN=probe stops after setup, term1 after September.
 * Every figure is recomputed from SQL (bootstrap role, read-only session) and
 * from what the harness sent. Postgres keeps real time; its now() uses are
 * listed in sql-now-inventory.json (coverage limit).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadStackContext, repoRootFromHere, ResultsRecorder } from '../../foundation/index.js';

import { istInstant } from './calendar.js';
import { leaversTc, rollover } from './phases/rollover.js';
import { setupPhase } from './phases/setup.js';
import { copyBellSchedules, timetableAtBoundary } from './phases/timetable.js';
import {
  afterRollover,
  feesSetup,
  paymentPlan,
  simulateMonth,
  yearBoundary,
  yearEnd,
} from './phases/year.js';
import { buildNowInventory } from './sql-now-inventory.js';
import { createWorld, type World } from './world.js';

const ctx = loadStackContext();
const rec = new ResultsRecorder(ctx.outDir, 't06-compressed-year', { trackDir: __dirname });
let w: World;
let payments: ReturnType<typeof paymentPlan> = [];
let blocked = '';

/** Runs a phase; a thrown setup error blocks the later phases (recorded, not hidden). */
async function phase(name: string, fn: () => Promise<void>) {
  if (blocked) {
    rec.record(`phase:${name}`, 'skip', { reason: `blocked by ${blocked}` });
    return;
  }
  try {
    await fn();
  } catch (err) {
    blocked = name;
    rec.record(`phase:${name}`, false, {
      detail: `error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

beforeAll(async () => {
  w = await createWorld(ctx, rec);
});

afterAll(async () => {
  const inv = buildNowInventory(repoRootFromHere());
  writeFileSync(join(ctx.outDir, 'sql-now-inventory.json'), `${JSON.stringify(inv, null, 2)}\n`);
  rec.coverage(
    'database clock uses the simulation cannot move (decides money/status/date)',
    inv.summary.decides,
    inv.uses.length,
  );
  if (w) {
    const days = [...w.sent.values()].reduce((s, m) => s + m.size, 0);
    rec.coverage(
      'school days x sampled sections recorded',
      days,
      w.plan.schoolDays.length * w.sample.length,
    );
    rec.coverage(
      'sampled sections of the year (classes)',
      w.sample.length,
      Number(
        (
          await w.q<{ n: string }>(
            `SELECT count(*)::text AS n FROM classes WHERE tenant_id = $1 AND academic_period_id = $2`,
            [
              '00000000-0000-4000-8000-00000000a501',
              w.periodId || '00000000-0000-0000-0000-000000000000',
            ],
          )
        )[0]?.n ?? 0,
      ),
    );
    rec.coverage('months checked', w.span === 'year' ? 12 : w.span === 'term1' ? 6 : 0, 12);
    try {
      await w.clock.reset();
    } catch {
      /* the stack is torn down next */
    }
    await w.close();
  }
  rec.write();
});

describe('t06 compressed academic year', () => {
  it('setup: clock, tenant zone, year, terms, calendar', async () => {
    await phase('setup', () => setupPhase(w));
  });

  it('rollover into the simulated year, timetable at the boundary', async () => {
    if (w.span === 'probe') return;
    await phase('rollover-in', async () => {
      await w.at(istInstant(w.plan.previousEndDate, 23, 0));
      await copyBellSchedules(w, w.sourcePeriodId, w.periodId);
      await rollover(w, {
        prefix: 'rollover:in',
        source: w.sourcePeriodId,
        target: w.periodId,
        withFees: true,
      });
      await timetableAtBoundary(w, w.sourcePeriodId, w.periodId, 'timetable:in');
    });
  });

  it('academic-year boundary in IST, fee structure and invoices', async () => {
    if (w.span === 'probe') return;
    await phase('boundary', async () => {
      await yearBoundary(w);
      await feesSetup(w);
      payments = paymentPlan(w);
    });
  });

  for (let i = 0; i < 12; i++) {
    it(`month ${i + 1} of the year`, async () => {
      if (w.span === 'probe' || (w.span === 'term1' && i >= 6)) return;
      const m = w.plan.months[i]!;
      await phase(`month-${m.ym}`, () => simulateMonth(w, m, payments));
    });
  }

  it('year end and rollover into the next year', async () => {
    if (w.span !== 'year') return;
    await phase('year-end', () => yearEnd(w));
    await phase('rollover-out', async () => {
      const { plan } = w;
      await w.at(istInstant(plan.endDate, 23, 57));
      const next = await w.must<{ id: string }>(
        w.as('admin').post('/api/v1/academic-periods', {
          name: `AY ${plan.next.label}`,
          code: plan.next.code,
          startDate: plan.next.startDate,
          endDate: plan.next.endDate,
          status: 'inactive',
          kind: 'year',
        }),
        'create next year',
      );
      w.nextPeriodId = next.id;
      await copyBellSchedules(w, w.periodId, w.nextPeriodId);
      await rollover(w, {
        prefix: 'rollover:out',
        source: w.periodId,
        target: w.nextPeriodId,
        withFees: true,
      });
      await timetableAtBoundary(w, w.periodId, w.nextPeriodId, 'timetable:out');
      await leaversTc(w, w.periodId, plan.label);
      await w.must(
        w.as('admin').put(`/api/v1/academic-periods/${w.nextPeriodId}`, { status: 'active' }),
        'open next year',
      );
      await w.must(
        w.as('admin').put(`/api/v1/academic-periods/${w.periodId}`, { status: 'inactive' }),
        'close the year',
      );
      await afterRollover(w);
    });
  });

  it('no case failed (pending-fix cases excepted)', () => {
    expect(rec.failures()).toEqual([]);
  });
});
