/**
 * The remaining report families: library overdues and fines summary,
 * scholarship utilization, and the assessment report-card PDF.
 *
 * Library: loans are issued and fines assessed through the API; two loans
 * are back-dated in SQL (the API refuses a past due date) so they are
 * overdue. Expected: overdue list = open loans with due_at < now; fine =
 * min(ceil(days overdue) × policy cents/day, cap); per-student summary = Σ
 * open/paid fines. Scholarship: groups recomputed from applications and paid
 * disbursements of approved applications. Report card: grading scheme,
 * assessment items and results entered through the API, job generated and
 * processed, PDF text checked (text-level) against the weighted average
 * recomputed from assessment_items/assessment_results.
 */
import { randomUUID } from 'node:crypto';

import { api, brief, check, migratorTx, q, raw, S, staff, type T13 } from '../harness.js';
import { pdfLiteralStrings } from '../parse.js';
import { describeDiff, diffOk, diffRows, type Row } from '../recompute.js';

const idOf = (r: { json?: unknown }) => (r.json as { id?: string } | undefined)?.id;

// ─── Library ────────────────────────────────────────────────────────────────

export async function reconcileLibrary(h: T13): Promise<void> {
  const lib = staff(h, 'librarian');
  const students = (
    await q<{ id: string }>(
      h,
      `SELECT student_id::text AS id FROM enrollments WHERE tenant_id = $1 AND status = 'ENROLLED' ORDER BY student_id OFFSET 20 LIMIT 2`,
      [S],
    )
  ).map((r) => r.id);
  const item = await api(h, lib).post('/api/v1/library/items', {
    title: `aitest t13 ${randomUUID().slice(0, 8)}`,
    copies: 4,
  });
  const itemId = idOf(item);
  if (!itemId || students.length < 2) {
    check(h, 'report:library:seeded', false, `item ${brief(item)}; students ${students.length}`);
    return;
  }
  const loans: string[] = [];
  for (const studentId of [students[0], students[0], students[1], students[1]]) {
    const r = await api(h, lib).post('/api/v1/library/circulation/checkout', {
      itemId,
      studentId,
      patronUserId: randomUUID(),
    });
    const id = idOf(r);
    if (id) loans.push(id);
  }
  check(h, 'report:library:seeded', loans.length === 4, `${loans.length}/4 loans issued`);
  if (loans.length < 4) return;
  // Back-date two loans (5 and 2 days late); one more will be returned on time.
  await migratorTx(h, S, async (c) => {
    await c.query(
      `UPDATE library_loans SET due_at = now() - interval '5 days 2 hours', checkout_at = now() - interval '20 days' WHERE tenant_id = $1 AND id = $2`,
      [S, loans[0]],
    );
    await c.query(
      `UPDATE library_loans SET due_at = now() - interval '1 day 3 hours', checkout_at = now() - interval '15 days' WHERE tenant_id = $1 AND id = $2`,
      [S, loans[2]],
    );
  });
  await api(h, lib).post('/api/v1/library/circulation/return', { loanId: loans[3] });
  const policyRes = await api(h, lib).get('/api/v1/library/fines/policy');
  const policy =
    (policyRes.json as { data?: Record<string, number> } | Record<string, number>) ?? {};
  const pol = ('data' in policy ? policy.data : policy) as {
    centsPerDay?: number;
    capCents?: number;
  };
  const fines: Array<{ id: string; loan: string; amount: number; days: number }> = [];
  for (const loanId of [loans[0]!, loans[2]!]) {
    const r = await api(h, lib).post('/api/v1/library/fines/assess', { loanId });
    const j = r.json as
      { amountCents?: number; overdueDays?: number; fine?: { id?: string } } | undefined;
    if (r.status < 300 && j?.fine?.id)
      fines.push({
        id: j.fine.id,
        loan: loanId,
        amount: j.amountCents ?? -1,
        days: j.overdueDays ?? -1,
      });
    else check(h, `report:library:fine-assessed:${loanId.slice(0, 8)}`, false, brief(r));
  }
  const wantDays: Record<string, number> = { [loans[0]!]: 6, [loans[2]!]: 2 };
  const badFines = fines
    .map((f) => {
      const want = Math.min(wantDays[f.loan]! * (pol.centsPerDay ?? 0), pol.capCents ?? Infinity);
      return f.days !== wantDays[f.loan] || f.amount !== want
        ? `${f.loan.slice(0, 8)}: days ${f.days} (want ${String(wantDays[f.loan])}), amount ${f.amount} (want ${want})`
        : '';
    })
    .filter(Boolean);
  check(
    h,
    'report:library:fine-amount-equals-policy',
    fines.length === 2 && badFines.length === 0,
    `policy ${String(pol.centsPerDay)} cents/day cap ${String(pol.capCents)}; ${badFines.join('; ') || 'both fines equal ceil(days) × rate'}`,
  );
  if (fines[0]) {
    const pay = await api(h, lib).post(`/api/v1/library/fines/${fines[0].id}/pay`, {
      paymentMethod: 'cash',
      reference: `AIT13-CASH-${fines[0].id.slice(0, 8)}`,
    });
    check(h, 'report:library:fine-paid', pay.status < 300, brief(pay));
  }
  // Overdue list (all pages) vs SQL.
  const got: Row[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const r = await api(h, lib).get('/api/v1/library/overdues', {
      query: { page: String(page), pageSize: '100' },
    });
    const body = r.json as { data?: Row[]; meta?: { totalPages?: number } } | undefined;
    got.push(...(body?.data ?? []));
    if (r.status !== 200 || page >= (body?.meta?.totalPages ?? 1)) break;
  }
  const want = await q<Row>(
    h,
    `SELECT id::text AS id, item_id::text AS "itemId", student_id::text AS "studentId", status
       FROM library_loans WHERE tenant_id = $1 AND status <> 'returned' AND due_at < now()`,
    [S],
  );
  const d = diffRows(want, got, (r) => String(r['id']), ['itemId', 'studentId', 'status']);
  check(
    h,
    'report:library:overdues',
    diffOk(d),
    `${got.length} overdue rows vs ${want.length}; ${describeDiff(d)}`,
  );
  check(
    h,
    'report:library:overdues-exclude-returned-and-current',
    !got.some((r) => r['id'] === loans[1] || r['id'] === loans[3]),
    `current loan ${loans[1]!.slice(0, 8)} and returned loan ${loans[3]!.slice(0, 8)} not listed`,
  );
  // Fines summary per student vs SQL.
  for (const [i, studentId] of students.entries()) {
    const r = await api(h, lib).get('/api/v1/library/fines/summary', { query: { studentId } });
    const g = r.json as
      { openAmountCents?: number; paidAmountCents?: number; openCount?: number } | undefined;
    const [s] = await q<{ open: string; paid: string; n: string }>(
      h,
      `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE status = 'open'), 0)::text AS open,
              COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid'), 0)::text AS paid,
              count(*) FILTER (WHERE status = 'open')::text AS n
         FROM library_fines WHERE tenant_id = $1 AND student_id = $2`,
      [S, studentId],
    );
    check(
      h,
      `report:library:fines-summary:student-${i + 1}`,
      r.status === 200 &&
        g?.openAmountCents === Number(s?.open) &&
        g?.paidAmountCents === Number(s?.paid) &&
        g?.openCount === Number(s?.n),
      `${r.status}; open ${String(g?.openAmountCents)}/${String(s?.open)} paid ${String(g?.paidAmountCents)}/${String(s?.paid)} count ${String(g?.openCount)}/${String(s?.n)}`,
    );
  }
  h.evidence['library'] = { overdues: got.length, fines: fines.length, policy: pol };
}

// ─── Scholarship utilization ────────────────────────────────────────────────

const GROUP_SQL: Record<string, string> = {
  program: 'a.program_id::text',
  gender: "COALESCE(a.gender, 'unknown')",
  institution: 'a.institution_id::text',
};

export async function reconcileScholarship(h: T13): Promise<void> {
  for (const tenant of ['S', 'AA'] as const) {
    const tid = h.ctx.fixtures.tenants[tenant].id;
    const admin = h.ctx.tokens.principal('admin', tenant);
    for (const groupBy of Object.keys(GROUP_SQL)) {
      const id = `report:scholarship-utilization:${tenant}:${groupBy}`;
      const r = await api(h, admin).get('/api/v1/scholarships/reports/utilization', {
        query: { groupBy },
      });
      if (r.status !== 200) {
        check(h, id, false, brief(r));
        continue;
      }
      const body = r.json as {
        data?: Record<string, unknown>;
      } & Record<string, unknown>;
      const got = (body.data ?? body) as {
        totalApplications: number;
        totalApproved: number;
        totalDisbursed: number;
        totalAmountCents: number;
        breakdown: Row[];
      };
      const apps = await q<{ g: string; n: number; ok: number }>(
        h,
        `SELECT ${GROUP_SQL[groupBy]!} AS g, count(*)::int AS n, (count(*) FILTER (WHERE a.status = 'approved'))::int AS ok
           FROM scholarship_applications a WHERE a.tenant_id = $1 GROUP BY 1`,
        [tid],
      );
      const disb = await q<{ g: string; n: number; cents: string }>(
        h,
        `SELECT ${GROUP_SQL[groupBy]!} AS g, count(*)::int AS n,
                COALESCE(SUM(COALESCE(d.amount_cents, round(d.amount * 100))), 0)::text AS cents
           FROM scholarship_disbursements d JOIN scholarship_applications a ON a.id = d.application_id AND a.tenant_id = d.tenant_id
          WHERE d.tenant_id = $1 AND d.payment_status = 'paid' AND a.status = 'approved' GROUP BY 1`,
        [tid],
      );
      const groups = new Map<string, Row>();
      for (const a of apps)
        groups.set(a.g, {
          groupValue: a.g,
          applicationCount: a.n,
          approvedCount: a.ok,
          disbursedAmountCents: 0,
          utilizationRate: a.n > 0 ? Math.round((a.ok / a.n) * 10000) / 100 : 0,
        });
      for (const x of disb) {
        const g = groups.get(x.g) ?? {
          groupValue: x.g,
          applicationCount: 0,
          approvedCount: 0,
          disbursedAmountCents: 0,
          utilizationRate: 0,
        };
        g['disbursedAmountCents'] = Number(g['disbursedAmountCents']) + Number(x.cents);
        groups.set(x.g, g);
      }
      const d = diffRows(
        [...groups.values()],
        got.breakdown ?? [],
        (x) => String(x['groupValue']),
        ['applicationCount', 'approvedCount', 'disbursedAmountCents', 'utilizationRate'],
      );
      const totals =
        got.totalApplications === apps.reduce((s, a) => s + a.n, 0) &&
        got.totalApproved === apps.reduce((s, a) => s + a.ok, 0) &&
        got.totalDisbursed === disb.reduce((s, x) => s + x.n, 0) &&
        got.totalAmountCents === disb.reduce((s, x) => s + Number(x.cents), 0);
      check(
        h,
        id,
        diffOk(d) && totals,
        `${(got.breakdown ?? []).length} groups vs ${groups.size}; totals ${totals ? 'equal' : `differ (${got.totalApplications}/${got.totalApproved}/${got.totalDisbursed}/${got.totalAmountCents})`}; ${describeDiff(d)}`,
      );
    }
  }
}

// ─── Assessment report card (PDF) ───────────────────────────────────────────

export async function reconcileAssessmentReportCard(h: T13): Promise<void> {
  const admin = staff(h, 'admin');
  const id = 'report:assessment-report-card';
  const [ctx] = await q<{ student: string; institution: string; period: string }>(
    h,
    `SELECT student_id::text AS student, institution_id::text AS institution, academic_period_id::text AS period
       FROM enrollments WHERE tenant_id = $1 AND status = 'ENROLLED' ORDER BY student_id OFFSET 30 LIMIT 1`,
    [S],
  );
  const [subject] = await q<{ id: string; name: string }>(
    h,
    `SELECT id::text, name FROM subjects WHERE tenant_id = $1 ORDER BY id LIMIT 1`,
    [S],
  );
  if (!ctx || !subject) {
    check(h, `${id}:seeded`, false, 'no enrolled student or subject in S');
    return;
  }
  const steps: string[] = [];
  const scheme = await api(h, admin).post('/api/v1/grading-schemes', {
    name: `aitest t13 ${randomUUID().slice(0, 6)}`,
    type: 'numeric',
    minValue: 0,
    maxValue: 100,
    thresholds: [
      { grade: 'A', minScore: 80, maxScore: 100, descriptor: 'Excellent' },
      { grade: 'B', minScore: 60, maxScore: 79.99, descriptor: 'Good' },
      { grade: 'C', minScore: 0, maxScore: 59.99, descriptor: 'Needs work' },
    ],
  });
  steps.push(`scheme ${scheme.status}`);
  const items = await api(h, admin).post('/api/v1/assessment-items', {
    subjectId: subject.id,
    academicPeriodId: ctx.period,
    gradingSchemeId: idOf(scheme),
    items: [
      { name: 'Unit test', weight: 40, maxScore: 50, minScore: 0 },
      { name: 'Term exam', weight: 60, maxScore: 100, minScore: 0 },
    ],
  });
  steps.push(`items ${items.status}`);
  const itemRows = await q<{ id: string; name: string }>(
    h,
    `SELECT id::text, name FROM assessment_items WHERE tenant_id = $1 AND subject_id = $2 AND academic_period_id = $3 AND grading_scheme_id::text = $4`,
    [S, subject.id, ctx.period, idOf(scheme) ?? ''],
  );
  for (const it of itemRows) {
    const r = await api(h, admin).post('/api/v1/results', {
      subjectId: subject.id,
      academicPeriodId: ctx.period,
      studentId: ctx.student,
      assessmentItemId: it.id,
      score: it.name === 'Unit test' ? 37 : 71,
    });
    steps.push(`result ${r.status}`);
  }
  const tpl = await api(h, admin).post('/api/v1/report-cards/templates', {
    name: `aitest t13 ${randomUUID().slice(0, 6)}`,
    templateContent: '<h1>Term Report</h1>',
    isDefault: true,
  });
  steps.push(`template ${tpl.status}`);
  const gen = await api(h, admin).post('/api/v1/report-cards/generate', {
    studentId: ctx.student,
    academicPeriodId: ctx.period,
    institutionId: ctx.institution,
    templateId: idOf(tpl),
  });
  const jobId =
    (gen.json as { id?: string; jobId?: string } | undefined)?.id ??
    (gen.json as { jobId?: string } | undefined)?.jobId;
  steps.push(`generate ${gen.status}`);
  if (!jobId) {
    check(h, `${id}:generated`, false, `${steps.join(', ')}; ${brief(gen)}`);
    return;
  }
  const proc = await api(h, admin).post(`/api/v1/report-cards/jobs/${jobId}/process`, {});
  steps.push(`process ${proc.status}`);
  const dl = await raw(h, admin, `/api/v1/report-cards/jobs/${jobId}/download`);
  if (dl.status !== 200 || !dl.buf.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    check(
      h,
      `${id}:generated`,
      false,
      `${steps.join(', ')}; download ${dl.status} ${dl.contentType}; ${brief(proc)}`,
    );
    return;
  }
  // Expected weighted average from SQL (item-normalised, weight pro-rated, scheme range).
  const rows = await q<{
    name: string;
    weight: number;
    max: number;
    min: number;
    score: number | null;
    smin: number;
    smax: number;
  }>(
    h,
    `SELECT i.name, i.weight::float8 AS weight, i.max_score::float8 AS max, i.min_score::float8 AS min, r.score::float8 AS score, g.min_value::float8 AS smin, g.max_value::float8 AS smax
       FROM assessment_items i JOIN grading_schemes g ON g.id = i.grading_scheme_id AND g.tenant_id = i.tenant_id
       LEFT JOIN assessment_results r ON r.assessment_item_id = i.id AND r.tenant_id = i.tenant_id AND r.student_id = $2
      WHERE i.tenant_id = $1 AND i.subject_id = $3 AND i.academic_period_id = $4`,
    [S, ctx.student, subject.id, ctx.period],
  );
  let wsum = 0;
  let wtot = 0;
  for (const r of rows) {
    if (r.score == null) continue;
    wsum += (((r.score - r.min) / (r.max - r.min)) * 100 * r.weight) / 100;
    wtot += r.weight;
  }
  const smin = rows[0]?.smin ?? 0;
  const smax = rows[0]?.smax ?? 100;
  const avg =
    wtot > 0 ? Math.round((smin + ((wsum / wtot) * 100 * (smax - smin)) / 100) * 100) / 100 : 0;
  const grade = avg >= 80 ? 'A' : avg >= 60 ? 'B' : 'C';
  const [name] = await q<{ n: string }>(
    h,
    `SELECT trim(first_name || ' ' || last_name) AS n FROM students WHERE tenant_id = $1 AND id = $2`,
    [S, ctx.student],
  );
  const text = pdfLiteralStrings(dl.buf);
  const has = (s: string) => text.some((t) => t === s || t.includes(s));
  const want = [subject.name, avg.toFixed(1), grade, name?.n ?? ctx.student, '37.0', '71.0'];
  const missing = want.filter((w) => !has(w));
  check(
    h,
    `${id}:pdf-text`,
    missing.length === 0,
    `text-level: ${steps.join(', ')}; expected weighted average ${avg} grade ${grade}; ${missing.length ? `not drawn: ${missing.join(', ')}` : 'subject, average, grade, name and item scores drawn'}`,
  );
  h.evidence['assessmentReportCard'] = { avg, grade, items: rows.length };
}
