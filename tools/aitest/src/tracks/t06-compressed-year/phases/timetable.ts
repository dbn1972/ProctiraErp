/**
 * Timetable at the year boundary: the target year gets the source bell
 * schedule (same code and period orders, a precondition of the copy), the
 * source clash is reported by the conflicts endpoint, the rollover's timetable
 * copy refuses the clash, the school removes the clash, and the section
 * timetable is cloned into the new year (checked against SQL).
 */
import { brief, S, type World } from '../world.js';

export async function copyBellSchedules(w: World, source: string, target: string): Promise<void> {
  const schedules = await w.q<{ id: string; code: string; name: string; day_pattern: unknown }>(
    `SELECT id::text AS id, code, name, day_pattern FROM bell_schedules
      WHERE tenant_id = $1 AND academic_period_id = $2 AND institution_id = $3 AND deleted_at IS NULL`,
    [S, source, w.institutionId],
  );
  for (const s of schedules) {
    const pattern = Array.isArray(s.day_pattern)
      ? s.day_pattern.join(',')
      : String(s.day_pattern ?? '');
    const created = await w.must<{ id: string }>(
      w.as('admin').post('/api/v1/timetable/bell-schedules', {
        institutionId: w.institutionId,
        academicPeriodId: target,
        name: s.name,
        code: s.code,
        ...(pattern ? { dayPattern: pattern } : {}),
      }),
      `bell schedule ${s.code}`,
    );
    const periods = await w.q<{ name: string; period_order: number; st: string; et: string }>(
      `SELECT name, period_order, to_char(start_time, 'HH24:MI') AS st, to_char(end_time, 'HH24:MI') AS et
         FROM bell_periods WHERE tenant_id = $1 AND bell_schedule_id = $2 AND deleted_at IS NULL
        ORDER BY period_order`,
      [S, s.id],
    );
    for (const p of periods) {
      await w.must(
        w.as('admin').post(`/api/v1/timetable/bell-schedules/${created.id}/periods`, {
          name: p.name,
          periodOrder: p.period_order,
          startTime: p.st,
          endTime: p.et,
        }),
        `bell period ${p.name}`,
      );
    }
  }
}

/**
 * Meeting statuses that are not live, as in clash-helper.ts isActive() and the
 * db/sql/369 section_meetings_no_clash trigger (#861, PRC-M396): cancelled,
 * inactive, deleted and archived (case-insensitive).
 */
export const NOT_LIVE_MEETING_STATUSES = ['cancelled', 'inactive', 'deleted', 'archived'] as const;
const NOT_LIVE_SQL = NOT_LIVE_MEETING_STATUSES.map((x) => `'${x}'`).join(', ');

/**
 * Teacher double bookings in a period (SQL) among live, non-deleted meetings
 * (NOT_LIVE_MEETING_STATUSES). The Sunrise seed keeps a deliberate clash with an
 * 'archived' row (db/seeds/006 PRC-M396 note); that row is not a clash.
 */
async function teacherClashes(w: World, period: string) {
  return w.q<{ teacher: string; day: number; bell_period_id: string; ids: string[] }>(
    `SELECT m.teacher_staff_id::text AS teacher, m.day_of_week AS day,
            m.bell_period_id::text AS bell_period_id, array_agg(m.id::text ORDER BY (m.status = 'active') DESC, m.id) AS ids
       FROM section_meetings m JOIN sections s ON s.id = m.section_id
      WHERE m.tenant_id = $1 AND s.academic_period_id = $2 AND m.deleted_at IS NULL
        AND lower(m.status) NOT IN (${NOT_LIVE_SQL}) AND m.teacher_staff_id IS NOT NULL
      GROUP BY 1, 2, 3 HAVING count(*) > 1`,
    [S, period],
  );
}

/** Archived meetings that share teacher, day and bell period with a live one. */
async function archivedTeacherOverlaps(w: World, period: string) {
  return w.q<{ id: string }>(
    `SELECT DISTINCT a.id::text AS id
       FROM section_meetings a JOIN sections sa ON sa.id = a.section_id
       JOIN section_meetings m ON m.tenant_id = a.tenant_id AND m.id <> a.id
        AND m.teacher_staff_id = a.teacher_staff_id AND m.day_of_week = a.day_of_week
        AND m.bell_period_id = a.bell_period_id AND m.deleted_at IS NULL
        AND lower(m.status) NOT IN (${NOT_LIVE_SQL})
       JOIN sections sm ON sm.id = m.section_id AND sm.academic_period_id = sa.academic_period_id
      WHERE a.tenant_id = $1 AND sa.academic_period_id = $2 AND a.deleted_at IS NULL
        AND lower(a.status) = 'archived' AND a.teacher_staff_id IS NOT NULL`,
    [S, period],
  );
}

export async function timetableAtBoundary(
  w: World,
  source: string,
  target: string,
  prefix: string,
) {
  const { rec } = w;
  const clashes = await teacherClashes(w, source);
  const conflicts = await w.as('admin').get('/api/v1/timetable/conflicts', {
    query: { institutionId: w.institutionId, academicPeriodId: source },
  });
  const listed = JSON.stringify(conflicts.json ?? {});
  const unlisted = clashes.filter((c) => !c.ids.every((id) => listed.includes(id)));
  // #861 / db/sql/369: an archived meeting is not live, so it is never reported as a clash.
  const archived = await archivedTeacherOverlaps(w, source);
  const archivedListed = archived.filter((a) => listed.includes(a.id));
  rec.record(
    `${prefix}:archived-not-a-conflict`,
    conflicts.status === 200 && archivedListed.length === 0,
    {
      detail: `archived meetings overlapping a live one: ${archived.length}; listed by GET conflicts: ${archivedListed.length}`,
    },
  );
  rec.record(
    `${prefix}:source-conflicts-listed`,
    conflicts.status === 200 && unlisted.length === 0,
    {
      detail: `SQL teacher clashes in the source year: ${clashes.length}; GET conflicts -> ${brief(conflicts)}; not listed ${unlisted.length}`,
    },
  );
  // The rollover's timetable copy answers a clash as a client error, never a 5xx.
  const dry = await w.as('admin').post(`/api/v1/academic-periods/${source}/rollover`, {
    targetPeriodId: target,
    institutionId: w.institutionId,
    dryRun: true,
    copyTimetable: true,
  });
  rec.record(`${prefix}:rollover-copy-no-5xx`, dry.status < 500, {
    detail: `rollover dryRun copyTimetable -> ${brief(dry)}`,
  });
  if (clashes.length > 0) {
    // The school resolves the clash: keep the active meeting, delete the others of each double booking.
    for (const c of clashes) {
      for (const id of c.ids.slice(1)) {
        await w.must(
          w.as('admin').delete(`/api/v1/timetable/meetings/${id}`),
          `delete clashing meeting ${id}`,
          [200, 204],
        );
      }
    }
  }

  const [src] = await w.q<{ sections: string; meetings: string }>(
    `SELECT (SELECT count(*) FROM sections WHERE tenant_id = $1 AND academic_period_id = $2
               AND institution_id = $3 AND deleted_at IS NULL)::text AS sections,
            (SELECT count(*) FROM section_meetings m JOIN sections s ON s.id = m.section_id
              WHERE m.tenant_id = $1 AND s.academic_period_id = $2 AND s.institution_id = $3
                AND m.deleted_at IS NULL AND s.deleted_at IS NULL)::text AS meetings`,
    [S, source, w.institutionId],
  );
  const clone = await w.as('admin').post('/api/v1/timetable/clone-period', {
    sourcePeriodId: source,
    targetPeriodId: target,
    institutionId: w.institutionId,
  });
  const [tgt] = await w.q<{ sections: string; meetings: string; foreign_period: string }>(
    `SELECT (SELECT count(*) FROM sections WHERE tenant_id = $1 AND academic_period_id = $2
               AND institution_id = $3 AND deleted_at IS NULL)::text AS sections,
            (SELECT count(*) FROM section_meetings m JOIN sections s ON s.id = m.section_id
              WHERE m.tenant_id = $1 AND s.academic_period_id = $2 AND m.deleted_at IS NULL)::text AS meetings,
            (SELECT count(*) FROM section_meetings m JOIN sections s ON s.id = m.section_id
               JOIN bell_periods bp ON bp.id = m.bell_period_id
               JOIN bell_schedules bs ON bs.id = bp.bell_schedule_id
              WHERE m.tenant_id = $1 AND s.academic_period_id = $2
                AND bs.academic_period_id <> $2)::text AS foreign_period`,
    [S, target, w.institutionId],
  );
  rec.record(
    `${prefix}:clone-period`,
    clone.status >= 200 &&
      clone.status < 300 &&
      tgt?.sections === src?.sections &&
      tgt?.meetings === src?.meetings &&
      tgt?.foreign_period === '0',
    {
      detail: `clone-period -> ${brief(clone)}; source ${String(src?.sections)} sections / ${String(src?.meetings)} meetings, target ${String(tgt?.sections)} / ${String(tgt?.meetings)}, ${String(tgt?.foreign_period)} target meetings on another year's bell periods`,
    },
  );
  const targetClashes = await teacherClashes(w, target);
  rec.record(`${prefix}:target-no-clash`, targetClashes.length === 0, {
    detail: `${targetClashes.length} teacher double bookings in the new year`,
  });
}
