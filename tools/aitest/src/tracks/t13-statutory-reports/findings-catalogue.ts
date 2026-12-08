/**
 * Finding definitions for t13. A failing case names one key; every failing
 * case under the same key becomes one finding row (one root cause, one fix).
 * Keys are ordered by first discovery so finding ids stay stable between runs.
 */
import type { Finding } from '../../foundation/index.js';

export interface FindingDef {
  severity: Finding['severity'];
  category: Finding['category'];
  module: string;
  title: string;
  evidence: string;
  expected: string;
  prc_match: string;
}

export const FINDING_DEFS = {
  'board-cohort-cap': {
    severity: 'high',
    category: 'grade',
    module: 'gradebook',
    title:
      'Board export default cohort silently drops board-ready candidates: only the first 100 enrolled students (by national id) are considered',
    evidence:
      'POST /api/v1/gradebook/board-exports {boardCode, institutionId} without limit on the cert tenant; gradebook-service.ts createBoardExportJob limit default 100, pg-gradebook-repository.ts listBoardExportCandidates LIMIT',
    expected:
      'the pack lists every enrolled candidate whose required subjects have locked/published grades (or the API refuses/pages instead of truncating), and the job reports how many were left out',
    prc_match: '',
  },
  'board-export-500-timeout': {
    severity: 'medium',
    category: 'grade',
    module: 'gradebook',
    title:
      'Board export with limit 500 (the schema maximum) intermittently fails with 500 "Query read timeout" after about 30 s; it succeeded in about 0.15 s in one of four fresh runs',
    evidence:
      'POST /api/v1/gradebook/board-exports {boardCode: CBSE, institutionId, limit: 500} on the cert tenant (500 enrolled, 129 board-ready): 500 after 30.3-30.9 s in three of four fresh-stack runs, 201 in 126-151 ms in the fourth and in a rerun on a kept stack; the 100-candidate default took 0.1-1.9 s; root cause not isolated (a lock wait or plan change is suspected, not proven)',
    expected:
      'a 500-candidate pack is generated within the request budget every time (or queued with async: true)',
    prc_match: '',
  },
  'dues-utc-due-date': {
    severity: 'medium',
    category: 'money',
    module: 'fees',
    title:
      'Fee dues report takes the UTC calendar date of due_at as the due date, so an invoice due at IST midnight is overdue on its due day and overdueDays is one too high',
    evidence:
      'GET /api/v1/fees/reports/dues vs SQL (due_at AT TIME ZONE tenant zone)::date; fees-service.ts overdueOn uses invoice.dueAt.toISOString().slice(0, 10)',
    expected:
      'due date = tenant-local calendar date of due_at (AIT-T06-004/005 rule: a due date is payable all that local day)',
    prc_match: '',
  },
  'catalogue-fee-dues-face': {
    severity: 'medium',
    category: 'money',
    module: 'report',
    title:
      'Catalogue "Fee dues" report shows each open invoice at its face amount, not the amount still due, so part-paid invoices are overstated and it disagrees with /fees/reports/dues',
    evidence:
      'POST /api/v1/reports/generate {reportKey: fee_dues} CSV vs SQL face − succeeded payments; providers.ts loadFeeDues selects amount_cents',
    expected:
      'amount column = outstanding (face − succeeded payments, PRC-M249), fully paid invoices excluded; Σ equals /fees/reports/dues Σ openCents',
    prc_match: '',
  },
  'catalogue-attendance-holidays': {
    severity: 'low',
    category: 'other',
    module: 'report',
    title:
      'Catalogue "Attendance summary" counts rows on holiday/break days that the attendance export excludes',
    evidence:
      'POST /api/v1/reports/generate {reportKey: attendance_summary, filters.date: <holiday>} vs POST /api/v1/attendance/reports/export; providers.ts loadAttendance has no academic_calendar_events filter',
    expected:
      'holiday/break days of the academic calendar do not count (AIT-T06-008), the same as the attendance export',
    prc_match: '',
  },
  'xlsx-numbers-as-text': {
    severity: 'low',
    category: 'other',
    module: 'report',
    title:
      'Catalogue XLSX exports store every number (amounts in cents, counts, marks) as inline text, so spreadsheet totals and sorting are wrong',
    evidence:
      'POST /api/v1/reports/generate {format: xlsx}; xlsx-writer.ts writes every cell as t="inlineStr"',
    expected: 'numeric columns are numeric cells (t="n"); text columns stay text',
    prc_match: '',
  },
  'payroll-payable-days': {
    severity: 'low',
    category: 'money',
    module: 'staff',
    title:
      'Payroll register payableDays counts only present + ½ half days: paid leave and unmarked days are not payable, so it contradicts gross/LOP (0 for a fully paid staff member with no attendance rows)',
    evidence:
      'GET /api/v1/staff/payroll/export?month= rows vs SQL; hr-service.ts payableDays(present, halfDay)',
    expected:
      'payableDays = days in month − LOP days (PRC-M370 rule), consistent with grossCents − deductionsCents',
    prc_match: '',
  },
  'board-seed-fixtures': {
    severity: 'low',
    category: 'other',
    module: 'database',
    title:
      'Board-export certification seeds 003-005 are silent no-ops under the migrator (tenant lookup is RLS-filtered) and their grades are drafts, so no seeded candidate is board-ready',
    evidence:
      'psql -f db/seeds/005_sis_board_exports.sql as the migrator after 002: NOTICE tenant not found; with app.platform_admin bound the seeded grades have no locked_at/published_at (PRC-H064 eligibility)',
    expected:
      'the seeds apply under the production posture (bind app.platform_admin for the tenant lookup) and give one board-ready candidate per board, as the file header states',
    prc_match: 'PRC-L556',
  },
  'payroll-replace-query-rejected': {
    severity: 'medium',
    category: 'money',
    module: 'staff',
    title:
      'Payroll re-run cannot be requested over HTTP: GET /staff/payroll/export?replace=true is refused with 400 "replace must be a boolean", so a posted month cannot be reversed and re-posted after a correction',
    evidence:
      'GET /api/v1/staff/payroll/export?month=<m>&replace=true as admin; hr-routes.ts validates the query with validate() (no string-to-boolean conversion) against PayrollExportQuerySchema replace: Type.Boolean()',
    expected:
      '?replace=true reverses the posted run and posts a replacement (W1-DATA-07), returning a new runId',
    prc_match: '',
  },
  'pdf-truncates-cells': {
    severity: 'low',
    category: 'other',
    module: 'report',
    title:
      'Catalogue PDF exports cut every cell wider than its column to "..." (ids, invoice titles, even header labels), so the PDF loses data the CSV has',
    evidence:
      'POST /api/v1/reports/generate {format: pdf} text-level vs CSV; packages/shared/pdf-lite pdf-document.ts table() truncateToWidth',
    expected:
      'every value of the CSV is readable in the PDF (wrap, smaller font, landscape or fewer columns), headers whole',
    prc_match: '',
  },
  'payroll-lines-not-persisted': {
    severity: 'low',
    category: 'money',
    module: 'staff',
    title:
      'Posted payroll runs never write staff_payroll_lines (lines live only in staff_payroll_runs.lines_json), so per-staff payroll history readers see none',
    evidence:
      'GET /api/v1/staff/payroll/export then SQL; db/sql/062 creates staff_payroll_lines, prisma-staff-repository.ts PRC-L157 dependent-count and privacy tenant-data-registry read it, pg-hr-ops-store.ts never inserts it',
    expected:
      'one staff_payroll_lines row per register row of a posted run (or the readers use lines_json)',
    prc_match: '',
  },
  'marketing-statutory-claims': {
    severity: 'low',
    category: 'other',
    module: 'public-website',
    title:
      'Public website claims UDISE+ ready exports and mid-day-meal counts that have no code path',
    evidence:
      'apps/public-website/src/app/page.tsx and product/page.tsx vs discover.ts statutory search',
    expected: 'marketing claims match shipped reports, or the reports exist',
    prc_match: '',
  },
  unexpected: {
    severity: 'medium',
    category: 'other',
    module: 'report',
    title: 'Report reconciliation mismatch without a catalogued root cause (triage needed)',
    evidence: 'see cases',
    expected: 'report output equals source rows',
    prc_match: '',
  },
} as const satisfies Record<string, FindingDef>;

export type FindingKey = keyof typeof FINDING_DEFS;
