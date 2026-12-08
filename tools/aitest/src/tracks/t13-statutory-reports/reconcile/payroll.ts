/**
 * Payroll register export (GET /staff/payroll/export?month=) and the staff
 * attendance summary for the seeded month, recomputed from staff,
 * staff_contracts, staff_hr_attendance and approved unpaid leave with the
 * PRC-M370 LOP rule (default divisor: calendar days). Also checks the CSV
 * equals the JSON rows and the persisted run (staff_payroll_runs/lines).
 * No PF/ESI/PT/TDS columns exist; those returns are listed in gaps.md.
 */
import { brief, check, q, S, type T13 } from '../harness.js';
import { csvObjects, parseCsv } from '../parse.js';
import {
  daysInMonth,
  describeDiff,
  diffOk,
  diffRows,
  expectedPayroll,
  type PayrollExpectation,
  type Row,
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
  const statutoryCols = Object.keys(got.rows[0] ?? {}).filter((k) =>
    /pf|esi|tds|professional|tax/i.test(k),
  );
  h.evidence['payroll'] = {
    month,
    rows: got.rows.length,
    grossCents: g,
    deductionsCents: ded,
    netCents: net,
    statutoryCols,
  };
}
