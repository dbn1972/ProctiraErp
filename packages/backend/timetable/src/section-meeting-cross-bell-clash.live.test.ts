/**
 * PRC-M396 (residual) — the database rejects teacher/section/room clashes across
 * bell schedules (db/sql/369 trg_section_meetings_no_clash), on live Postgres as
 * the runtime role.
 *
 * Before (RED, origin/main): 232's unique indexes only covered the same bell
 * period. Two writers booking one teacher into overlapping periods of two
 * different bell schedules took different advisory locks (keyed on the period),
 * both passed the service check and both committed; a direct insert was never
 * checked.
 * After (GREEN): the trigger serialises writers per (tenant, institution) and
 * raises 23P01 section_meetings_no_clash, which the repository maps to the
 * 409 TIMETABLE_CLASH; adjacent (non-overlapping) periods and other academic
 * periods are still allowed, exactly like the service rule.
 */
import { randomUUID } from 'node:crypto';
import { withPgTenant } from '@proctira/database';
import { ensurePgTestStaff } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';

import { getSharedTimetablePool, PgTimetableRepository } from './pg-timetable-repository.js';
import { TimetableClashError } from './timetable-errors.js';

const DATABASE_URL = requireLiveDatabaseUrl({
  suite: 'section-meeting-cross-bell-clash.live.test',
});
const pool = getSharedTimetablePool();
const live = Boolean(DATABASE_URL) && pool !== null;

async function seed() {
  const tenantId = randomUUID();
  const areaId = randomUUID();
  const institutionId = randomUUID();
  const academicPeriodId = randomUUID();
  const otherPeriodId = randomUUID();
  const suffix = tenantId.slice(0, 8);
  await withPgTenant(pool!, tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [tenantId, `m396-${suffix}`, `m396-${tenantId}`],
    );
    await client.query(
      `INSERT INTO geographic_areas (id, tenant_id, name, code, level, parent_id, path, lft, rgt)
       VALUES ($1, $2, 'Root', 'ROOT', 0, NULL, '/', 1, 2)`,
      [areaId, tenantId],
    );
    await client.query(
      `INSERT INTO institutions (id, tenant_id, name, code, area_id, type, sector, ownership)
       VALUES ($1, $2, 'Clash School', $3, $4, 'SCHOOL', 'PUBLIC', 'GOVERNMENT')`,
      [institutionId, tenantId, `CS-${suffix}`, areaId],
    );
    await client.query(
      `INSERT INTO academic_periods (id, tenant_id, name, code, start_date, end_date)
       VALUES ($1, $2, 'AY 2026-27', $3, '2026-04-01', '2027-03-31'),
              ($4, $2, 'AY 2027-28', $5, '2027-04-01', '2028-03-31')`,
      [academicPeriodId, tenantId, `AY-${suffix}`, otherPeriodId, `AY2-${suffix}`],
    );
  });
  const repo = new PgTimetableRepository(pool!);
  const now = new Date().toISOString();
  async function schedule(code: string, periodAp: string, start: string, end: string) {
    const s = await repo.createBellSchedule({
      id: randomUUID(),
      tenantId,
      institutionId,
      academicPeriodId: periodAp,
      code,
      name: code,
      dayPattern: '1,2,3,4,5',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    });
    const p = await repo.createPeriod({
      id: randomUUID(),
      tenantId,
      bellScheduleId: s.id,
      name: `${code}-1`,
      periodOrder: 1,
      startTime: start,
      endTime: end,
      createdAt: now,
      updatedAt: now,
    });
    return p.id;
  }
  async function section(code: string, periodAp = academicPeriodId) {
    const s = await repo.createSection({
      id: randomUUID(),
      tenantId,
      institutionId,
      academicPeriodId: periodAp,
      gradeId: null,
      code,
      name: code,
      primaryTeacherId: null,
      defaultRoomId: null,
      capacity: 30,
      status: 'DRAFT',
      publishedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return s.id;
  }
  const staffId = randomUUID();
  await ensurePgTestStaff(pool!, tenantId, staffId);
  return {
    tenantId,
    institutionId,
    academicPeriodId,
    otherPeriodId,
    repo,
    now,
    schedule,
    section,
    staffId,
  };
}

type Seed = Awaited<ReturnType<typeof seed>>;

function meeting(
  f: Seed,
  sectionId: string,
  periodId: string,
  academicPeriodId = f.academicPeriodId,
) {
  return {
    id: randomUUID(),
    tenantId: f.tenantId,
    institutionId: f.institutionId,
    academicPeriodId,
    sectionId,
    subjectId: null,
    staffId: f.staffId,
    periodId,
    roomId: null,
    dayOfWeek: 1,
    status: 'active',
    createdAt: f.now,
    updatedAt: f.now,
  };
}

/** Lets every caller through the service-level check only once all `parties` reached it. */
function barrier(parties: number) {
  let waiting: Array<() => void> = [];
  return () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
      if (waiting.length >= parties) {
        const all = waiting;
        waiting = [];
        all.forEach((go) => go());
      }
    });
}

describe('PRC-M396 cross-bell-schedule clash guard (live)', () => {
  it.skipIf(!live)(
    'two concurrent bookings of one teacher into overlapping periods of different schedules: one wins',
    async () => {
      const f = await seed();
      const morning = await f.schedule('MORN', f.academicPeriodId, '08:00', '08:45');
      const shifted = await f.schedule('SHIFT', f.academicPeriodId, '08:30', '09:15');
      const sectionA = await f.section('A');
      const sectionB = await f.section('B');
      const wait = barrier(2);
      const results = await Promise.allSettled([
        f.repo.createMeetingAtomic(f.tenantId, meeting(f, sectionA, morning), wait),
        f.repo.createMeetingAtomic(f.tenantId, meeting(f, sectionB, shifted), wait),
      ]);
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(TimetableClashError);
    },
  );

  it.skipIf(!live)('a direct overlapping insert with the service bypassed is 23P01', async () => {
    const f = await seed();
    const morning = await f.schedule('MORN', f.academicPeriodId, '08:00', '08:45');
    const shifted = await f.schedule('SHIFT', f.academicPeriodId, '08:30', '09:15');
    const sectionA = await f.section('A');
    const sectionB = await f.section('B');
    await f.repo.createMeeting(meeting(f, sectionA, morning));
    await expect(
      withPgTenant(pool!, f.tenantId, (client) =>
        client.query(
          `INSERT INTO section_meetings (tenant_id, section_id, bell_period_id, day_of_week, teacher_staff_id)
           VALUES ($1, $2, $3, 1, $4)`,
          [f.tenantId, sectionB, shifted, f.staffId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23P01', constraint: 'section_meetings_no_clash' });
  });

  it.skipIf(!live)(
    'an archived meeting is not live: it neither clashes nor blocks (db/seeds/006 shape)',
    async () => {
      const f = await seed();
      const morning = await f.schedule('MORN', f.academicPeriodId, '08:00', '08:45');
      const shifted = await f.schedule('SHIFT', f.academicPeriodId, '08:30', '09:15');
      const sectionA = await f.section('A');
      const sectionB = await f.section('B');
      const sectionC = await f.section('C');
      await f.repo.createMeeting(meeting(f, sectionA, morning));
      const insert = (sectionId: string, periodId: string, status: string) =>
        withPgTenant(pool!, f.tenantId, (client) =>
          client.query(
            `INSERT INTO section_meetings (tenant_id, section_id, bell_period_id, day_of_week, teacher_staff_id, status)
             VALUES ($1, $2, $3, 1, $4, $5)`,
            [f.tenantId, sectionId, periodId, f.staffId, status],
          ),
        );
      // Same teacher, same bell period as the active meeting (232 is scoped to 'active').
      await expect(insert(sectionB, morning, 'archived')).resolves.toBeDefined();
      // An overlapping active meeting is checked against the active one only.
      await expect(insert(sectionC, shifted, 'active')).rejects.toMatchObject({
        code: '23P01',
        constraint: 'section_meetings_no_clash',
      });
    },
  );

  it.skipIf(!live)('adjacent periods and another academic period are not clashes', async () => {
    const f = await seed();
    const first = await f.schedule('P1', f.academicPeriodId, '08:00', '08:45');
    const adjacent = await f.schedule('P2', f.academicPeriodId, '08:45', '09:30');
    const nextYear = await f.schedule('NY', f.otherPeriodId, '08:00', '08:45');
    const sectionA = await f.section('A');
    const sectionB = await f.section('B');
    const sectionNext = await f.section('N', f.otherPeriodId);
    await f.repo.createMeeting(meeting(f, sectionA, first));
    await expect(f.repo.createMeeting(meeting(f, sectionB, adjacent))).resolves.toBeDefined();
    await expect(
      f.repo.createMeeting(meeting(f, sectionNext, nextYear, f.otherPeriodId)),
    ).resolves.toBeDefined();
  });
});
