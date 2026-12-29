/**
 * Payroll register export (GET /staff/payroll/export?month=) and the staff
 * attendance summary for the seeded month, recomputed from staff,
 * staff_contracts, staff_hr_attendance and approved unpaid leave with the
 * PRC-M370 LOP rule (default divisor: calendar days). Also checks the CSV
 * equals the JSON rows and the persisted run (staff_payroll_runs/lines).
 *
 * PR-B6: staff with a statutory profile also carry EPF, ESI, PT and TDS (needs CA
 * verification). Their expected deductions add the employee shares recomputed in
 * recompute.ts from the rule JSON files and the tenant's settings; every other row
 * keeps the LOP-only expectation. The ECR/ESI/TDS returns themselves are PR-B7.
 */
import { brief, check, q, S, type T13 } from '../harness.js';
import { csvObjects, parseCsv } from '../parse.js';
import {
  daysInMonth,
  describeDiff,
  diffOk,
  diffRows,
  expectedPayroll,
  expectedPayrollStatutory,
  loadStatutoryRules,
  taxYearOf,
  type PayrollExpectation,
  type Row,
  type StatutoryExpectation,
  type StatutorySource,
} from '../recompute.js';
import type { SeedResult } from '../seed-extra.js';

const COLS = [
  'daysPresent',
  'leaveDays',
  'absentDays',
  'grossCents',
  'deductionsCents',
  'netCents',
] as const;

export async function reconcilePayroll(h: T13, seed: SeedResult): Promise<void> {
  const p = seed.payroll;
  if (!p) {
    check(h, 'report:payroll:seeded', false, 'payroll seed did not run');
    return;
  }
  const month = p.month;
  const from = `${month}-01`;
  const to = `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
  const admin = h.ctx.tokens.principal('admin', 'S');

  // Staff attendance summary first (read-only), then the export (posts the run).
  const sum = await h.ctx
    .api()
    .as(admin)
    .get('/api/v1/staff/attendance/summary', { query: { month } });
  const att = await q<{ staff_id: string; d: string; status: string }>(
    h,
    `SELECT staff_id::text, attendance_date::text AS d, status FROM staff_hr_attendance
      WHERE tenant_id = $1 AND attendance_date BETWEEN $2 AND $3`,
    [S, from, to],
  );
  const byStaff = new Map<string, Array<{ date: string; status: string }>>();
  for (const a of att)
    byStaff.set(a.staff_id, [...(byStaff.get(a.staff_id) ?? []), { date: a.d, status: a.status }]);
  const wantSummary: Row[] = [...byStaff].map(([staffId, rows]) => {
    const c = (s: string) => rows.filter((r) => r.status === s).length;
    return {
      staffId,
      present: c('present'),
      absent: c('absent'),
      leave: c('leave'),
      halfDay: c('half_day'),
    };
  });
  const gotSummary = (sum.json as { data?: Row[] } | undefined)?.data ?? [];
  const sd = diffRows(wantSummary, gotSummary, (r) => String(r['staffId']), [
    'present',
    'absent',
    'leave',
    'halfDay',
  ]);
  check(
    h,
    'report:staff-attendance-summary:rows',
    sum.status === 200 && diffOk(sd),
    `${sum.status}; ${gotSummary.length} rows vs ${wantSummary.length}; ${describeDiff(sd)}`,
  );

  const first = await h.ctx
    .api()
    .as(admin)
    .get('/api/v1/staff/payroll/export', { query: { month } });
  if (first.status !== 200) {
    check(h, 'report:payroll:generated', false, brief(first));
    return;
  }
  // W1-DATA-07: ?replace=true reverses the posted run and posts a replacement from today's rows.
  const r = await h.ctx
    .api()
    .as(admin)
    .get('/api/v1/staff/payroll/export', { query: { month, replace: 'true' } });
  const firstRun = (first.json as { runId?: string }).runId;
  const replacedRun = (r.json as { runId?: string } | undefined)?.runId;
  check(
    h,
    'report:payroll:replace-via-query',
    r.status === 200 && Boolean(replacedRun) && replacedRun !== firstRun,
    `GET ?month=${month}&replace=true -> ${brief(r)}`,
    'payroll-replace-query-rejected',
  );
  const final = r.status === 200 ? r : first;
  const got = final.json as {
    rows: Array<Row & { staffId: string; payableDays: number }>;
    csv: string;
    runId: string;
    trialBalance: { debitCents: number; creditCents: number };
  };
  const staffRows = await q<{
    id: string;
    first_name: string;
    last_name: string;
    eligible: boolean;
  }>(
    h,
    `SELECT s.id::text, s.first_name, s.last_name,
            CASE WHEN s.custom_data->'__offboard'->>'status' = 'offboarded'
                 THEN (s.custom_data->'__offboard'->>'effectiveDate') >= $2
                 ELSE COALESCE(s.custom_data->'__profile'->>'status', 'ACTIVE') <> 'INACTIVE' END AS eligible
       FROM staff s WHERE s.tenant_id = $1 AND s.deleted_at IS NULL`,
    [S, from],
  );
  const contracts = await q<{
    staff_id: string;
    start: string;
    end: string | null;
    gross: string;
    band: string;
    status: string;
  }>(
    h,
    `SELECT staff_id::text, start_date::text AS start, end_date::text AS "end", monthly_gross_cents::text AS gross,
            salary_band AS band, status FROM staff_contracts WHERE tenant_id = $1`,
    [S],
  );
  const unpaid = await q<{ staff_id: string; start: string; end: string }>(
    h,
    `SELECT staff_id::text, start_date::text AS start, end_date::text AS "end" FROM staff_leave_requests
      WHERE tenant_id = $1 AND leave_type = 'unpaid' AND status = 'approved' AND start_date <= $3 AND end_date >= $2`,
    [S, from, to],
  );
  const grossOf = (staffId: string): { gross: number; band: string } => {
    const c = contracts
      .filter(
        (x) =>
          x.staff_id === staffId &&
          x.status !== 'terminated' &&
          x.start <= to &&
          (!x.end || x.end >= from),
      )
      .sort((a, b) => b.start.localeCompare(a.start))[0];
    if (!c) return { gross: 0, band: '' };
    if (Number(c.gross) > 0) return { gross: Number(c.gross), band: c.band };
    return {
      gross: /^\d+(\.\d{1,2})?$/.test(c.band.trim()) ? Math.round(Number(c.band) * 100) : 0,
      band: c.band,
    };
  };
  const grossIn = (staffId: string, f: string, t: string): number => {
    const c = contracts
      .filter(
        (x) =>
          x.staff_id === staffId &&
          x.status !== 'terminated' &&
          x.start <= t &&
          (!x.end || x.end >= f),
      )
      .sort((a, b) => b.start.localeCompare(a.start))[0];
    if (!c) return 0;
    if (Number(c.gross) > 0) return Number(c.gross);
    return /^\d+(\.\d{1,2})?$/.test(c.band.trim()) ? Math.round(Number(c.band) * 100) : 0;
  };
  const expected: Array<PayrollExpectation & { name: string; salaryBand: string }> = staffRows
    .filter((s) => s.eligible)
    .map((s) => {
      const { gross, band } = grossOf(s.id);
      const days: string[] = [];
      for (const u of unpaid.filter((x) => x.staff_id === s.id)) {
        let d = u.start < from ? from : u.start;
        const end = u.end > to ? to : u.end;
        while (d <= end) {
          days.push(d);
          d = new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
        }
      }
      return {
        ...expectedPayroll(
          {
            staffId: s.id,
            monthlyGrossCents: gross,
            attendance: byStaff.get(s.id) ?? [],
            unpaidLeaveDates: days,
          },
          month,
        ),
        name: `${s.first_name} ${s.last_name}`.trim(),
        salaryBand: band,
      };
    });
  // PR-B6: profiled staff deduct the recomputed employee statutory shares too.
  const statutory = await expectedStatutory(h, month, from, to, expected, grossIn);
  for (const e of expected) {
    const st = statutory.byStaff.get(e.staffId);
    if (!st) continue;
    e.deductionsCents += st.employeeTotalCents;
    e.netCents -= st.employeeTotalCents;
  }
  const d = diffRows(expected as unknown as Row[], got.rows, (x) => String(x['staffId']), [
    ...COLS,
    'name',
    'salaryBand',
  ]);
  check(
    h,
    'report:payroll:rows',
    diffOk(d),
    `${got.rows.length} rows vs ${expected.length} eligible staff; ${describeDiff(d)}`,
  );
  const seeded = new Set(p.staff.map((x) => x.staffId));
  const seededRows = expected.filter((e) => seeded.has(e.staffId));
  const seedDiff = diffRows(
    seededRows as unknown as Row[],
    got.rows.filter((x) => seeded.has(x.staffId)),
    (x) => String(x['staffId']),
    [...COLS],
  );
  check(h, 'report:payroll:seeded-lop-rows', diffOk(seedDiff), describeDiff(seedDiff));
  const pd = diffRows(expected as unknown as Row[], got.rows, (x) => String(x['staffId']), [
    'payableDays',
  ]);
  check(h, 'report:payroll:payable-days', diffOk(pd), describeDiff(pd, 3), 'payroll-payable-days');

  // CSV equals the JSON rows.
  const csv = csvObjects(parseCsv(got.csv));
  const cd = diffRows(got.rows, csv, (x) => String(x['staffId']), [
    'name',
    'salaryBand',
    ...COLS,
    'payableDays',
  ]);
  check(h, 'report:payroll:csv-equals-rows', diffOk(cd), describeDiff(cd));
  // Totals and the persisted run.
  const g = got.rows.reduce((s, x) => s + Number(x['grossCents']), 0);
  const ded = got.rows.reduce((s, x) => s + Number(x['deductionsCents']), 0);
  const net = got.rows.reduce((s, x) => s + Number(x['netCents']), 0);
  check(
    h,
    'report:payroll:totals-balance',
    net === g - ded &&
      got.trialBalance.debitCents === g &&
      got.trialBalance.creditCents === ded + net,
    `gross ${g} deductions ${ded} net ${net}; trial ${got.trialBalance.debitCents}/${got.trialBalance.creditCents}`,
  );
  const [run] = await q<{
    gross: string;
    ded: string;
    net: string;
    json_lines: string;
    table_lines: string;
  }>(
    h,
    `SELECT r.gross_cents::text AS gross, r.deductions_cents::text AS ded, r.net_cents::text AS net,
            COALESCE(jsonb_array_length(r.lines_json), 0)::text AS json_lines,
            (SELECT count(*) FROM staff_payroll_lines l WHERE l.tenant_id = r.tenant_id AND l.run_id = r.id)::text AS table_lines
       FROM staff_payroll_runs r WHERE r.tenant_id = $1 AND r.id = $2`,
    [S, got.runId],
  );
  check(
    h,
    'report:payroll:persisted-run-equals-export',
    Number(run?.gross) === g &&
      Number(run?.ded) === ded &&
      Number(run?.net) === net &&
      Number(run?.json_lines) === got.rows.length,
    `run ${got.runId}: gross ${String(run?.gross)} deductions ${String(run?.ded)} net ${String(run?.net)} lines_json ${String(run?.json_lines)} vs export ${got.rows.length} rows`,
  );
  check(
    h,
    'report:payroll:per-staff-lines-persisted',
    Number(run?.table_lines) === got.rows.length,
    `staff_payroll_lines rows for run ${got.runId}: ${String(run?.table_lines)} vs ${got.rows.length} register rows`,
    'payroll-lines-not-persisted',
  );
  await reconcileStatutoryColumns(h, seed, got, expected, statutory);
  const statutoryCols = [
    ...new Set(
      got.rows.flatMap((x) =>
        Object.keys((x as { statutory?: Record<string, unknown> }).statutory ?? {}),
      ),
    ),
  ].filter((k) => /pf|esi|tds|pt|eps|edli/i.test(k));
  h.evidence['payroll'] = {
    month,
    rows: got.rows.length,
    grossCents: g,
    deductionsCents: ded,
    netCents: net,
    statutoryCols,
  };
}

// ─── PR-B6 statutory columns ────────────────────────────────────────────────

interface StatutoryContext {
  byStaff: Map<string, StatutoryExpectation>;
  settingsVersion: number | null;
}

/** Months of the tax year before `month`. */
function earlierMonths(month: string): string[] {
  const { taxYear } = taxYearOf(month);
  const start = Number(taxYear.slice(0, 4));
  const out: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(start, 3 + i, 1)).toISOString().slice(0, 7);
    if (d >= month) break;
    out.push(d);
  }
  return out;
}

async function expectedStatutory(
  h: T13,
  month: string,
  from: string,
  to: string,
  lopRows: ReadonlyArray<PayrollExpectation>,
  grossIn: (staffId: string, f: string, t: string) => number,
): Promise<StatutoryContext> {
  const rules = loadStatutoryRules(h.ctx.state.repoRoot);
  const profiles = await q<{
    staff_id: string;
    pf_enrolled: boolean;
    eps_eligible: boolean;
    is_pwd: boolean;
    gender: string | null;
    pt_state_code: string | null;
    tax_regime: 'new' | 'old';
    dob: string;
    basic_da: string | null;
  }>(
    h,
    `SELECT p.staff_id::text, p.pf_enrolled, p.eps_eligible, p.is_pwd, p.gender, p.pt_state_code,
            p.tax_regime, s.date_of_birth::text AS dob,
            (SELECT c.basic_da_cents::text FROM staff_contracts c
              WHERE c.tenant_id = p.tenant_id AND c.staff_id = p.staff_id AND c.status <> 'terminated'
                AND c.start_date <= $3::date AND (c.end_date IS NULL OR c.end_date >= $2::date)
              ORDER BY c.start_date DESC LIMIT 1) AS basic_da
       FROM staff_statutory_profiles p JOIN staff s ON s.tenant_id = p.tenant_id AND s.id = p.staff_id
      WHERE p.tenant_id = $1`,
    [S, from, to],
  );
  const [settings] = await q<{ version: number; settings: StatutorySource['settings'] }>(
    h,
    `SELECT version, settings FROM payroll_statutory_settings
      WHERE tenant_id = $1 AND effective_from <= $2::date
      ORDER BY effective_from DESC, version DESC LIMIT 1`,
    [S, from],
  );
  const { taxYear, index } = taxYearOf(month);
  const decl = await q<{
    staff_id: string;
    declared: Record<string, number>;
    pi: string;
    pt: string;
  }>(
    h,
    `SELECT staff_id::text, declared, previous_employer_income_cents::text AS pi,
            previous_employer_tds_cents::text AS pt
       FROM staff_tax_declarations WHERE tenant_id = $1 AND tax_year = $2`,
    [S, taxYear],
  );
  const runs = await q<{ lines: Array<Record<string, unknown>> }>(
    h,
    `SELECT DISTINCT ON (p.month) p.lines_json AS lines FROM staff_payroll_runs p
      WHERE p.tenant_id = $1 AND p.month = ANY($2::text[]) AND p.status = 'posted'
        AND p.csv_artifact IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM staff_payroll_runs r WHERE r.reverses_run_id = p.id AND r.status = 'reversal')
      ORDER BY p.month, p.created_at DESC`,
    [S, earlierMonths(month)],
  );
  const history = new Map<string, StatutorySource['history']>();
  for (const run of runs) {
    for (const l of run.lines ?? []) {
      const id = String(l['staffId']);
      const st = (l['statutory'] ?? null) as Record<string, number> | null;
      const prev = history.get(id) ?? {
        postedGrossCents: 0,
        tdsCents: 0,
        epfEmployeeCents: 0,
        ptCents: 0,
      };
      prev.postedGrossCents += st
        ? Number(st['taxableGrossCents'])
        : Math.max(0, Number(l['grossCents']) - Number(l['deductionsCents']));
      prev.tdsCents += st ? Number(st['tdsCents']) : 0;
      prev.epfEmployeeCents += st ? Number(st['epfEmployeeCents']) : 0;
      prev.ptCents += st ? Number(st['ptCents']) : 0;
      history.set(id, prev);
    }
  }
  const periodStartMonth = index < 6 ? `${taxYear.slice(0, 4)}-04` : `${taxYear.slice(0, 4)}-10`;
  const pFrom = `${periodStartMonth}-01`;
  const pTo = `${periodStartMonth}-${String(daysInMonth(periodStartMonth)).padStart(2, '0')}`;
  const lopBy = new Map(lopRows.map((r) => [r.staffId, r]));
  const byStaff = new Map<string, StatutoryExpectation>();
  for (const p of profiles) {
    const lop = lopBy.get(p.staff_id);
    if (!lop) continue; // not in this month's register
    const dRow = decl.find((x) => x.staff_id === p.staff_id);
    byStaff.set(
      p.staff_id,
      expectedPayrollStatutory(rules, {
        month,
        dateOfBirth: p.dob,
        pfEnrolled: p.pf_enrolled,
        epsEligible: p.eps_eligible,
        isPwd: p.is_pwd,
        gender: p.gender,
        ptStateCode: p.pt_state_code,
        taxRegime: p.tax_regime,
        basicDaCents: p.basic_da === null ? null : Number(p.basic_da),
        fullMonthGrossCents: lop.grossCents,
        grossCents: lop.grossCents,
        lopCents: lop.deductionsCents,
        payableDays: lop.payableDays,
        esiPeriodStartWagesCents: grossIn(p.staff_id, pFrom, pTo) || lop.grossCents,
        settings: settings?.settings ?? null,
        declaration: dRow
          ? {
              sec80cCents: Number(dRow.declared['sec80cCents'] ?? 0),
              sec80dCents: Number(dRow.declared['sec80dCents'] ?? 0),
              hraExemptCents: Number(dRow.declared['hraExemptCents'] ?? 0),
              otherCents: Number(dRow.declared['otherCents'] ?? 0),
              previousEmployerIncomeCents: Number(dRow.pi),
              previousEmployerTdsCents: Number(dRow.pt),
            }
          : null,
        history: history.get(p.staff_id) ?? {
          postedGrossCents: 0,
          tdsCents: 0,
          epfEmployeeCents: 0,
          ptCents: 0,
        },
      }),
    );
  }
  return { byStaff, settingsVersion: settings?.version ?? null };
}

const EPF_COLS = [
  'epfWagesCents',
  'epsWagesCents',
  'edliWagesCents',
  'epfEmployeeCents',
  'epsCents',
  'epfEmployerCents',
  'ncpDays',
] as const;
const ESI_COLS = ['esiWagesCents', 'esiEmployeeCents', 'esiEmployerCents'] as const;

async function reconcileStatutoryColumns(
  h: T13,
  seed: SeedResult,
  got: {
    rows: Array<Row & { staffId: string }>;
    csv: string;
    trialBalance: { debitCents: number; creditCents: number };
  } & { statutoryNotice?: string },
  expected: ReadonlyArray<PayrollExpectation>,
  ctx: StatutoryContext,
): Promise<void> {
  const st = seed.payrollStatutory;
  if (!st || st.staff.length === 0) {
    check(h, 'report:payroll:statutory:seeded', false, 'statutory payroll seed did not run');
    return;
  }
  const statOf = (r: Row): Row | null => (r as { statutory?: Row }).statutory ?? null;
  const profiled = got.rows.filter((r) => ctx.byStaff.has(r.staffId));
  const want = [...ctx.byStaff].map(([staffId, e]) => ({ staffId, ...e }) as Row);
  const gotStat = profiled.map((r) => ({ staffId: r.staffId, ...(statOf(r) ?? {}) }) as Row);
  const key = (x: Row) => String(x['staffId']);
  const epf = diffRows(want, gotStat, key, EPF_COLS);
  check(
    h,
    'report:payroll:statutory:epf',
    diffOk(epf) && want.length > 0,
    `${want.length} profiled; ${describeDiff(epf)}`,
  );
  const esi = diffRows(want, gotStat, key, ESI_COLS);
  const esiCovered = want.filter((x) => Number(x['esiEmployerCents']) > 0).length;
  check(
    h,
    'report:payroll:statutory:esi',
    diffOk(esi) && esiCovered > 0,
    `${esiCovered} covered; ${describeDiff(esi)}`,
  );
  const idOf = (k: string) => st.staff.find((x) => x.key === k)?.staffId ?? '';
  const noPt = gotStat.find((x) => x['staffId'] === idOf('epf-below-ceiling'));
  check(
    h,
    'report:payroll:statutory:pt-not-configured',
    Number(noPt?.['ptCents']) === 0 &&
      ((noPt?.['notes'] as string[] | undefined) ?? []).includes('PT not configured'),
    JSON.stringify({ ptCents: noPt?.['ptCents'], notes: noPt?.['notes'] }),
  );
  // Compare the rows whose state has a PT table on both sides (the others are checked by
  // pt-not-configured); every expected configured row must be present in the register.
  const ptWant = want.filter((x) => !x['ptNotConfigured']);
  const ptIds = new Set(ptWant.map(key));
  const ptd = diffRows(
    ptWant,
    gotStat.filter((x) => ptIds.has(key(x))),
    key,
    ['ptCents'],
  );
  const ptRows = ptWant.length;
  check(
    h,
    'report:payroll:statutory:pt-configured',
    diffOk(ptd) &&
      ptRows > 0 &&
      want.some((x) => !x['ptNotConfigured'] && Number(x['ptCents']) > 0),
    `${ptRows} rows with a ZZ table; ${describeDiff(ptd)}`,
  );
  const tds = diffRows(want, gotStat, key, ['tdsCents']);
  const tdsNonZero = want.filter((x) => Number(x['tdsCents']) > 0).length;
  check(
    h,
    'report:payroll:statutory:tds',
    diffOk(tds) && tdsNonZero > 0,
    `${tdsNonZero} with TDS; ${describeDiff(tds)}`,
  );
  const lopBy = new Map(expected.map((e) => [e.staffId, e]));
  const balanced = got.rows.every(
    (r) => Number(r['netCents']) === Number(r['grossCents']) - Number(r['deductionsCents']),
  );
  const profiledDeductions = profiled.every((r) => {
    const s = statOf(r)!;
    const sum = ['epfEmployeeCents', 'esiEmployeeCents', 'ptCents', 'tdsCents'].reduce(
      (a, k) => a + Number(s[k]),
      0,
    );
    // `expected` already holds LOP + recomputed shares; the row's own shares must add up too.
    return (
      Number(r['deductionsCents']) === Number(lopBy.get(r.staffId)?.deductionsCents) &&
      Number(r['deductionsCents']) - sum >= 0
    );
  });
  check(
    h,
    'report:payroll:statutory:net-balances',
    balanced && profiledDeductions && got.trialBalance.debitCents === got.trialBalance.creditCents,
    `rows balanced ${balanced}; profiled deductions = LOP + shares ${profiledDeductions}; trial ${got.trialBalance.debitCents}/${got.trialBalance.creditCents}`,
  );
  const unprofiled = got.rows.filter((r) => !ctx.byStaff.has(r.staffId));
  const ud = diffRows(
    expected.filter((e) => !ctx.byStaff.has(e.staffId)) as unknown as Row[],
    unprofiled,
    key,
    ['deductionsCents', 'netCents', 'grossCents'],
  );
  check(
    h,
    'report:payroll:statutory:unprofiled-unchanged',
    diffOk(ud) && unprofiled.every((r) => statOf(r) === null),
    `${unprofiled.length} unprofiled rows without a statutory block; ${describeDiff(ud)}`,
  );
  const versions = profiled.map(
    (r) => (statOf(r)?.['ruleVersions'] as { settings?: number } | undefined)?.settings,
  );
  check(
    h,
    'report:payroll:statutory:settings-versioned',
    st.versions.month !== null &&
      ctx.settingsVersion === st.versions.month &&
      versions.every((v) => v === st.versions.month),
    `month uses ${JSON.stringify([...new Set(versions)])}; seeded ${JSON.stringify(st.versions)}; SQL in force ${String(ctx.settingsVersion)}`,
  );
  const csv = csvObjects(parseCsv(got.csv));
  const cd = diffRows(
    gotStat.map((x) => ({
      ...x,
      statutoryNotes: ((x['notes'] as string[] | undefined) ?? []).join('; '),
    })),
    csv.filter((x) => ctx.byStaff.has(String(x['staffId']))),
    key,
    [
      'epfWagesCents',
      'epfEmployeeCents',
      'epsCents',
      'epfEmployerCents',
      'esiWagesCents',
      'esiEmployeeCents',
      'esiEmployerCents',
      'ptCents',
      'tdsCents',
      'statutoryNotes',
    ],
  );
  check(
    h,
    'report:payroll:statutory:csv-equals-rows',
    diffOk(cd) && got.statutoryNotice === 'needs CA verification',
    `notice ${String(got.statutoryNotice)}; ${describeDiff(cd)}`,
  );
  // Roles: teacher and registrar cannot change settings; neither can read a full PAN.
  const body = { effectiveFrom: '2099-01-01', settings: {} };
  const denied: string[] = [];
  for (const role of ['teacher', 'registrar']) {
    const p = h.ctx.tokens.principal(role, 'S');
    const r = await h.ctx.api().as(p).post('/api/v1/staff/payroll/statutory-settings', body);
    if (r.status !== 403) denied.push(`${role} -> ${r.status}`);
  }
  check(
    h,
    'report:payroll:statutory:config-roles',
    denied.length === 0,
    denied.join('; ') || 'teacher 403, registrar 403',
  );
  // Audit: profile writes are audited, and no audit row carries an identifier value.
  const audits = await q<{ entity_id: string; body: string }>(
    h,
    `SELECT entity_id, concat_ws(' ', before_values::text, after_values::text, metadata::text) AS body
       FROM audit_log_entries WHERE tenant_id = $1 AND entity_type = 'staff_statutory_profile'`,
    [S],
  );
  const target = idOf('epf-below-ceiling');
  const leaked = audits.filter((a) =>
    Object.values(st.identifiers).some((v) => a.body.includes(v)),
  );
  check(
    h,
    'report:payroll:statutory:audit-no-pan',
    audits.some((a) => a.entity_id === target) && leaked.length === 0,
    `${audits.length} profile audit rows; ${leaked.length} contain an identifier`,
  );
}
