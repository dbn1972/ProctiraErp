/**
 * Phase 1 (simulated mid-March of the seeded year): clock probe, the
 * tenant-zone boundary cases, the new year with its terms and calendar, and the
 * leap-day validation cases.
 */
import { addDays, isLeapYear, istInstant, weekday } from '../calendar.js';
import { brief, S, type World } from '../world.js';

/** A seeded class of the source year and two of its ENROLLED students (boundary probes). */
async function sourceProbe(w: World) {
  const [row] = await w.q<{ class_id: string }>(
    `SELECT e.class_id::text AS class_id FROM enrollments e
      WHERE e.tenant_id = $1 AND e.academic_period_id = $2 AND e.institution_id = $3
        AND e.status = 'ENROLLED' AND e.class_id IS NOT NULL
      GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`,
    [S, w.sourcePeriodId, w.institutionId],
  );
  if (!row) throw new Error('no seeded class in the source year');
  const students = (
    await w.q<{ id: string }>(
      `SELECT student_id::text AS id FROM enrollments
        WHERE tenant_id = $1 AND class_id = $2 AND status = 'ENROLLED' ORDER BY 1 LIMIT 2`,
      [S, row.class_id],
    )
  ).map((r) => r.id);
  return { classId: row.class_id, students };
}

export function attendanceBody(
  w: World,
  periodId: string,
  classId: string,
  date: string,
  records: Array<{ studentId: string; status: string }>,
) {
  return { institutionId: w.institutionId, classId, academicPeriodId: periodId, date, records };
}

/** First weekday on or after `day` that is not in the plan's year (source-year probes). */
function weekdayOnOrAfter(day: string): string {
  let d = day;
  while (weekday(d) === 0 || weekday(d) === 6) d = addDays(d, 1);
  return d;
}

export async function setupPhase(w: World): Promise<void> {
  const { plan, rec } = w;
  const y = plan.startYear;
  // ── Clock ──
  const opening = istInstant(`${y}-03-15`, 10, 0);
  const t0 = Date.now();
  await w.clock.set(opening);
  rec.record('clock:gateway-follows', true, {
    detail: `gateway /health timestamp follows ${opening.toISOString()} (ack + probe ${Date.now() - t0} ms)`,
  });

  // ── Tenant zone (before the admin saves a timezone): the seeded tenant's config says Asia/Kolkata ──
  const probe = await sourceProbe(w);
  const probeDay = weekdayOnOrAfter(`${y}-03-23`);
  await w.at(istInstant(probeDay, 0, 15));
  const cfg = await w.as('admin').post(
    '/api/v1/attendance/student/bulk',
    attendanceBody(
      w,
      w.sourcePeriodId,
      probe.classId,
      probeDay,
      probe.students.map((studentId) => ({ studentId, status: 'PRESENT' })),
    ),
  );
  const [tz] = await w.q<{ timezone: string; config_tz: string | null }>(
    `SELECT timezone, config->>'timezone' AS config_tz FROM tenants WHERE id = $1`,
    [S],
  );
  rec.record('tz:config-timezone-honoured', cfg.status === 201, {
    detail: `00:15 IST ${probeDay}, attendance for that IST day -> ${brief(cfg)}; tenants.timezone=${String(tz?.timezone)}, config.timezone=${String(tz?.config_tz)}, no tenant.settings document`,
  });

  // ── The school saves its timezone in tenant settings ──
  const settings = await w.must<Record<string, unknown>>(
    w.as('admin').get('/api/v1/tenant/settings'),
    'GET tenant settings',
  );
  const doc = {
    displayName: settings['displayName'],
    defaultLocale: settings['defaultLocale'],
    supportedLocales: settings['supportedLocales'],
    timezone: 'Asia/Kolkata',
    academicYearStartMonth: settings['academicYearStartMonth'],
    branding: settings['branding'],
    contact: settings['contact'],
  };
  await w.must(w.as('admin').put('/api/v1/tenant/settings', doc), 'PUT tenant settings');
  // The gateway caches the zone for 60 s of (simulated) time.
  await w.at(istInstant(probeDay, 0, 20));
  const todayOk = await w.as('admin').post(
    '/api/v1/attendance/student/bulk',
    attendanceBody(
      w,
      w.sourcePeriodId,
      probe.classId,
      probeDay,
      probe.students.map((studentId) => ({ studentId, status: 'PRESENT' })),
    ),
  );
  rec.record('ist:att:ist-today-at-0020-accepted', todayOk.status === 201, {
    detail: `00:20 IST ${probeDay} (${istInstant(probeDay, 0, 20).toISOString()}), date ${probeDay} -> ${brief(todayOk)}`,
  });
  const tomorrow = weekdayOnOrAfter(addDays(probeDay, 1));
  const early = await w.as('admin').post(
    '/api/v1/attendance/student/bulk',
    attendanceBody(
      w,
      w.sourcePeriodId,
      probe.classId,
      tomorrow,
      probe.students.map((studentId) => ({ studentId, status: 'PRESENT' })),
    ),
  );
  rec.record('ist:att:ist-tomorrow-refused', early.status === 422, {
    detail: `00:20 IST ${probeDay}, date ${tomorrow} -> ${brief(early)}`,
  });
  await w.at(istInstant(probeDay, 23, 45));
  const late = await w.as('admin').post(
    '/api/v1/attendance/student/bulk',
    attendanceBody(
      w,
      w.sourcePeriodId,
      probe.classId,
      addDays(probeDay, 1),
      probe.students.map((studentId) => ({ studentId, status: 'PRESENT' })),
    ),
  );
  rec.record('ist:att:next-ist-day-at-2345-refused', late.status === 422, {
    detail: `23:45 IST ${probeDay} (${istInstant(probeDay, 23, 45).toISOString()}), date ${addDays(probeDay, 1)} -> ${brief(late)}`,
  });

  // ── Leap-day validation on attendance ──
  if (!isLeapYear(y)) {
    const bad = `${y}-02-29`;
    const r = await w.as('admin').post(
      '/api/v1/attendance/student/bulk',
      attendanceBody(
        w,
        w.sourcePeriodId,
        probe.classId,
        bad,
        probe.students.map((studentId) => ({ studentId, status: 'PRESENT' })),
      ),
    );
    rec.record(`leap:att:invalid-${bad}-refused`, r.status === 400, { detail: brief(r) });
  }

  // ── The new year, its terms and a quarter ending on the leap day ──
  await w.at(istInstant(`${y}-03-15`, 11, 0));
  const year = await w.must<{ id: string }>(
    w.as('admin').post('/api/v1/academic-periods', {
      name: `AY ${plan.label}`,
      code: plan.code,
      startDate: plan.startDate,
      endDate: plan.endDate,
      status: 'inactive',
      kind: 'year',
    }),
    'create year',
  );
  w.periodId = year.id;
  for (const t of plan.terms) {
    const term = await w.must<{ id: string }>(
      w.as('admin').post('/api/v1/academic-periods', {
        name: t.name,
        code: t.code,
        startDate: t.startDate,
        endDate: t.endDate,
        status: 'inactive',
        kind: 'term',
        parentId: w.periodId,
      }),
      `create ${t.code}`,
    );
    w.termIds.push(term.id);
  }
  const feb = plan.leapDay ?? `${y + 1}-02-28`;
  const quarter = await w.as('admin').post('/api/v1/academic-periods', {
    name: `Q4 ${plan.label}`,
    code: `${plan.code}-Q4`,
    startDate: `${y}-12-01`,
    endDate: feb,
    status: 'inactive',
    kind: 'quarter',
    parentId: w.periodId,
  });
  const quarterBody = quarter.json as { endDate?: string } | undefined;
  rec.record(
    plan.leapDay ? `leap:period:quarter-ends-${feb}` : 'period:quarter-ends-feb-28',
    quarter.status === 201 && quarterBody?.endDate === feb,
    { detail: `create quarter ${y}-12-01..${feb} -> ${brief(quarter)}` },
  );
  const badEnd = `${y + 1}-02-30`;
  const badQuarter = await w.as('admin').post('/api/v1/academic-periods', {
    name: `Q-bad ${plan.label}`,
    code: `${plan.code}-QX`,
    startDate: `${y + 1}-01-01`,
    endDate: badEnd,
    status: 'inactive',
    kind: 'quarter',
    parentId: w.periodId,
  });
  const [badRows] = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM academic_periods WHERE tenant_id = $1 AND code = $2`,
    [S, `${plan.code}-QX`],
  );
  rec.record(
    `leap:period:invalid-${badEnd}-refused`,
    badQuarter.status === 400 && badRows?.n === '0',
    {
      detail: `create quarter ending ${badEnd} -> ${brief(badQuarter)}; rows ${String(badRows?.n)}`,
    },
  );
  // A period created from the invalid date is removed again so it cannot affect later phases.
  const badId = (badQuarter.json as { id?: string } | undefined)?.id;
  if (badQuarter.status === 201 && badId) {
    await w.must(
      w.as('admin').delete(`/api/v1/academic-periods/${badId}`),
      'delete invalid quarter',
      [200, 204],
    );
  }

  // ── Calendar ──
  const created: string[] = [];
  const failed: string[] = [];
  for (const e of plan.events) {
    const r = await w.as('admin').post(`/api/v1/academic-periods/${w.periodId}/calendar`, { ...e });
    if (r.status === 201) created.push(e.name);
    else failed.push(`${e.name}: ${brief(r)}`);
  }
  rec.record('cal:events-created', failed.length === 0, {
    detail: `${created.length}/${plan.events.length} events created${failed.length ? `; ${failed.join(' | ')}` : ''}`,
  });
  const listed = await w.as('admin').get(`/api/v1/academic-periods/${w.periodId}/calendar`);
  const rows =
    (
      listed.json as {
        data?: Array<{ name: string; startDate: string; endDate: string; kind: string }>;
      }
    )?.data ?? [];
  const missing = plan.events.filter(
    (e) =>
      !rows.some(
        (r) =>
          r.name === e.name &&
          r.startDate === e.startDate &&
          r.endDate === e.endDate &&
          r.kind === e.kind,
      ),
  );
  rec.record('cal:events-listed-with-dates', listed.status === 200 && missing.length === 0, {
    detail: `GET calendar -> ${listed.status}, ${rows.length} rows; missing or changed: ${missing.map((m) => m.name).join(', ') || 'none'}`,
  });
  if (plan.leapDay) {
    const leap = rows.find((r) => r.startDate === plan.leapDay);
    rec.record(`leap:cal:event-on-${plan.leapDay}`, Boolean(leap), {
      detail: leap
        ? `${leap.kind} '${leap.name}' on ${leap.startDate}`
        : 'no event on the leap day',
    });
  }
  const badCal = await w.as('admin').post(`/api/v1/academic-periods/${w.periodId}/calendar`, {
    kind: 'holiday',
    name: 'aitest invalid date',
    startDate: badEnd,
    endDate: badEnd,
  });
  const [badCalRows] = await w.q<{ n: string }>(
    `SELECT count(*)::text AS n FROM academic_calendar_events WHERE tenant_id = $1 AND name = 'aitest invalid date'`,
    [S],
  );
  rec.record(`leap:cal:invalid-${badEnd}-refused`, badCal.status === 400 && badCalRows?.n === '0', {
    detail: `${brief(badCal)}; rows ${String(badCalRows?.n)}`,
  });
}
