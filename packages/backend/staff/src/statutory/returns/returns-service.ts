/**
 * PR-B7 payroll returns: EPF ECR, ESI contribution, TDS quarterly data (Form 138 / 24Q),
 * Form 130 / 16 Part B, gratuity provision and bonus register.
 *
 * Every return is built from posted payroll runs (`findPayrollExport`, the current
 * unreversed run of a month) and the PR-B6 statutory blocks they carry; nothing is
 * recomputed from today's contracts except where a register needs Basic + DA (gratuity,
 * bonus). All reads go through the tenant-scoped stores (RLS in Postgres).
 *
 * Files carry the identifiers the upload needs (UAN, ESI IP number, PAN) in full; the
 * JSON summaries carry staff ids, totals and gaps only. Each file generation writes one
 * `payroll.return.generate` audit entry with kind, period, format and row count, never an
 * identifier or an amount. Every output: format unverified against official spec, needs
 * CA verification.
 */
import { buildXlsx, csvSafeText } from '@proctira/backend-report';
import { AppError } from '@proctira/common';

import { pickContractForMonth, type PayrollRow } from '../../hr-service.js';
import type { StaffContractRecord, StaffHrStore } from '../../hr-store.js';
import { readOffboardMeta } from '../../offboard-meta.js';
import { calendarDaysInMonth } from '../../payroll-compute.js';
import { emitStaffAudit, type StaffAuditSink } from '../../staff-audit.js';
import type { StaffService } from '../../staff-service.js';
import {
  bonusRuleFor,
  gratuityRuleFor,
  NEEDS_CA_LABEL,
  tdsRuleFor,
  type TdsRule,
} from '../rule-registry.js';
import type {
  StaffStatutoryProfile,
  StaffTaxDeclaration,
  StatutorySettingsVersion,
  StatutoryStore,
} from '../statutory-store.js';

import { bonusConfig, computeBonus, type BonusRow } from './bonus.js';
import { buildEpfEcr } from './epf-ecr.js';
import { buildEsiContribution } from './esi-contribution.js';
import { buildForm130PartB, form130Title } from './form130-part-b.js';
import {
  formatStatusLabel,
  UNVERIFIED_FORMAT_LABEL,
  type FormatSource,
  type PayrollReturnKind,
  type ReturnFormat,
} from './format-source.js';
import { BONUS_REGISTER_FORMAT } from './formats/bonus-register.js';
import { EPF_ECR_FORMAT } from './formats/epf-ecr.js';
import { ESI_CONTRIBUTION_FORMAT } from './formats/esi-contribution.js';
import { FORM130_PART_B_FORMAT } from './formats/form130-part-b.js';
import { GRATUITY_PROVISION_FORMAT } from './formats/gratuity-provision.js';
import {
  TDS_DEDUCTEE_FIELDS,
  TDS_QUARTERLY_FORMAT,
  TDS_SALARY_DETAIL_FIELDS,
} from './formats/tds-quarterly.js';
import { computeGratuity, type GratuityResult } from './gratuity.js';
import {
  buildSalaryDetails,
  buildTdsDeductees,
  lastDayOf,
  quarterMonths,
  salaryDetailCells,
  taxYearMonths,
  type PostedMonth,
  type TdsQuarter,
} from './tds-quarterly.js';
import {
  PayrollNotPostedError,
  rupees,
  StatutoryDataMissingError,
  type ReturnGap,
} from './types.js';

export type PayrollReturnQuery =
  | { kind: 'epf-ecr'; month: string }
  | { kind: 'esi-contribution'; month: string }
  | {
      kind: 'tds-quarterly';
      taxYear: string;
      quarter: TdsQuarter;
      part: 'deductees' | 'salary-details';
    }
  | { kind: 'form-130-part-b'; taxYear: string; staffId?: string }
  | { kind: 'gratuity-provision'; asOf: string }
  | { kind: 'bonus-register'; financialYear: string };

export interface ReturnFile {
  bytes: Buffer;
  contentType: string;
  filename: string;
  format: 'txt' | 'xlsx' | 'pdf';
  rows: number;
}

export interface ReturnSummary {
  kind: PayrollReturnKind;
  formName: string;
  period: string;
  formatStatus: string;
  label: string;
  source: FormatSource;
  caNotice: string;
  /** Run ids of the posted months the return reads (empty for gratuity). */
  runIds: string[];
  totals: Record<string, number>;
  gaps: ReturnGap[];
  notes: string[];
  /** Set when the upload file cannot be produced (the reason; staff ids are in gaps). */
  fileBlocked?: string;
  /** Establishment / employer / deductor codes from statutory settings (not personal data). */
  employer?: Record<string, string | null>;
}

export interface BuiltReturn {
  file: ReturnFile;
  summary: ReturnSummary;
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const REGISTER_NOTE = `${UNVERIFIED_FORMAT_LABEL}; ${NEEDS_CA_LABEL}`;

type HrReads = Pick<StaffHrStore, 'findPayrollExport' | 'listContracts'>;
type StatutoryReads = Pick<StatutoryStore, 'listProfiles' | 'listDeclarations' | 'settingsFor'>;

function periodOf(q: PayrollReturnQuery): string {
  switch (q.kind) {
    case 'epf-ecr':
    case 'esi-contribution':
      return q.month;
    case 'tds-quarterly':
      return `${q.taxYear}-${q.quarter}`;
    case 'form-130-part-b':
      return q.taxYear;
    case 'gratuity-provision':
      return q.asOf;
    case 'bonus-register':
      return q.financialYear;
  }
}

function filenameFor(kind: PayrollReturnKind, period: string, ext: string, suffix = ''): string {
  return `${kind}_${period}${suffix}_format-unverified.${ext}`;
}

/** XLSX with a text-safe first column guard on every text cell (formula injection). */
function xlsx(
  headers: readonly string[],
  rows: string[][],
  sheet: string,
  numeric: readonly boolean[],
): Buffer {
  const safe = rows.map((r) => r.map((c, i) => (numeric[i] ? c : csvSafeText(c))));
  return buildXlsx([...headers], safe, sheet, numeric);
}

function summaryBase(
  format: ReturnFormat,
  query: PayrollReturnQuery,
  runIds: string[],
  formName = format.formName,
): Omit<ReturnSummary, 'totals' | 'gaps' | 'notes'> {
  return {
    kind: format.kind,
    formName,
    period: periodOf(query),
    formatStatus: formatStatusLabel(format.source),
    label: UNVERIFIED_FORMAT_LABEL,
    source: format.source,
    caNotice: NEEDS_CA_LABEL,
    runIds,
  };
}

function tdsRuleOr422(taxYear: string): TdsRule {
  try {
    return tdsRuleFor(taxYear);
  } catch {
    throw new AppError(
      `No TDS rules for tax year ${taxYear} in this release`,
      'STATUTORY_RULES_MISSING',
      422,
    );
  }
}

/** A date before the first gratuity/bonus rule version is a 422, not a 500 (review R-F1). */
function datedRuleOr422(rule: 'gratuity' | 'bonus', date: string): void {
  try {
    if (rule === 'gratuity') gratuityRuleFor(date);
    else bonusRuleFor(date);
  } catch {
    throw new AppError(
      `No ${rule} rules for ${date} in this release`,
      'STATUTORY_RULES_MISSING',
      422,
    );
  }
}

export class PayrollReturnsService {
  constructor(
    private readonly hrStore: HrReads,
    private readonly statutoryStore: StatutoryReads,
    private readonly staffService: Pick<StaffService, 'listAll'>,
    private readonly auditSink: StaffAuditSink | null = null,
  ) {}

  /** Builds the file and its summary and writes the audit entry. */
  async generate(
    tenantId: string,
    query: PayrollReturnQuery,
    actorId: string | null,
  ): Promise<BuiltReturn> {
    const built = await this.build(tenantId, query, false);
    await emitStaffAudit(this.auditSink, {
      tenantId,
      action: 'payroll.return.generate',
      entityType: 'staff_payroll_return',
      // One searchable id per return and period (review R-F13); the run ids are metadata.
      entityId: `${query.kind}:${built.summary.period}`,
      actorId,
      operation: 'CREATE',
      before: null,
      after: null,
      metadata: {
        kind: query.kind,
        period: built.summary.period,
        format: built.file.format,
        rows: built.file.rows,
        runIds: built.summary.runIds,
        ...(query.kind === 'tds-quarterly' ? { part: query.part } : {}),
        ...(query.kind === 'form-130-part-b' && query.staffId ? { staffId: query.staffId } : {}),
      },
    });
    return built;
  }

  /** The summary only (no file, no audit); a blocked upload file is reported, not thrown. */
  async summary(tenantId: string, query: PayrollReturnQuery): Promise<ReturnSummary> {
    return (await this.build(tenantId, query, true)).summary;
  }

  private async build(
    tenantId: string,
    query: PayrollReturnQuery,
    forSummary: boolean,
  ): Promise<BuiltReturn> {
    switch (query.kind) {
      case 'epf-ecr':
        return this.epfEcr(tenantId, query, forSummary);
      case 'esi-contribution':
        return this.esi(tenantId, query, forSummary);
      case 'tds-quarterly':
        return this.tdsQuarterly(tenantId, query);
      case 'form-130-part-b':
        return this.form130(tenantId, query);
      case 'gratuity-provision':
        return this.gratuity(tenantId, query);
      case 'bonus-register':
        return this.bonus(tenantId, query);
    }
  }

  private async postedMonth(tenantId: string, month: string): Promise<PostedMonth | null> {
    const run = await this.hrStore.findPayrollExport(tenantId, month);
    if (!run) return null;
    return { month, runId: run.runId, rows: JSON.parse(run.rowsJson) as PayrollRow[] };
  }

  private async requirePosted(tenantId: string, months: readonly string[]): Promise<PostedMonth[]> {
    const out: PostedMonth[] = [];
    for (const month of months) {
      const pm = await this.postedMonth(tenantId, month);
      if (!pm) throw new PayrollNotPostedError(`Post the payroll for ${month} first`);
      out.push(pm);
    }
    return out;
  }

  private async postedIn(tenantId: string, months: readonly string[]): Promise<PostedMonth[]> {
    const out: PostedMonth[] = [];
    for (const month of months) {
      const pm = await this.postedMonth(tenantId, month);
      if (pm) out.push(pm);
    }
    if (out.length === 0) {
      throw new PayrollNotPostedError(`Post the payroll for ${months[0] ?? 'the period'} first`);
    }
    return out;
  }

  private async profiles(tenantId: string): Promise<Map<string, StaffStatutoryProfile>> {
    return new Map((await this.statutoryStore.listProfiles(tenantId)).map((p) => [p.staffId, p]));
  }

  private async settings(tenantId: string, date: string): Promise<StatutorySettingsVersion | null> {
    return this.statutoryStore.settingsFor(tenantId, date);
  }

  private async epfEcr(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'epf-ecr' }>,
    forSummary: boolean,
  ): Promise<BuiltReturn> {
    const [pm] = await this.requirePosted(tenantId, [query.month]);
    const profiles = await this.profiles(tenantId);
    const settings = await this.settings(tenantId, `${query.month}-01`);
    const base = summaryBase(EPF_ECR_FORMAT, query, [pm!.runId]);
    const employer = { establishmentCode: settings?.settings.epf?.establishmentCode ?? null };
    const notes = [
      'Upload with your own EPFO employer login; the portal validates the file.',
      'Refund of advances is not held and is always 0.',
    ];
    if (!employer.establishmentCode)
      notes.push('EPF establishment code not set in statutory settings');
    try {
      const r = buildEpfEcr(pm!.rows, profiles);
      return {
        file: {
          bytes: Buffer.from(r.text, 'utf8'),
          contentType: 'text/plain; charset=utf-8',
          filename: filenameFor('epf-ecr', query.month, 'txt'),
          format: 'txt',
          rows: r.lines.length,
        },
        summary: { ...base, totals: r.totals, gaps: r.gaps, notes, employer },
      };
    } catch (err) {
      if (!forSummary || !(err instanceof StatutoryDataMissingError)) throw err;
      return blocked(base, err, 'uan', notes, employer);
    }
  }

  private async esi(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'esi-contribution' }>,
    forSummary: boolean,
  ): Promise<BuiltReturn> {
    const [pm] = await this.requirePosted(tenantId, [query.month]);
    const profiles = await this.profiles(tenantId);
    const settings = await this.settings(tenantId, `${query.month}-01`);
    const staff = await this.staffService.listAll(tenantId);
    const left = new Map<string, string>();
    for (const s of staff) {
      const off = readOffboardMeta(s.customData);
      if (off) left.set(s.id, off.effectiveDate);
    }
    const base = summaryBase(ESI_CONTRIBUTION_FORMAT, query, [pm!.runId]);
    const employer = { employerCode: settings?.settings.esi?.employerCode ?? null };
    const notes = ['Upload with your own ESIC employer login; the portal validates the file.'];
    if (!settings?.settings.esi?.applicable)
      notes.push('ESI is off in statutory settings for this month');
    if (!employer.employerCode) notes.push('ESI employer code not set in statutory settings');
    try {
      const r = buildEsiContribution(pm!.rows, profiles, query.month, left);
      return {
        file: {
          bytes: xlsx(r.headers, r.cells, 'ESI contribution', r.numericColumns),
          contentType: XLSX,
          filename: filenameFor('esi-contribution', query.month, 'xlsx'),
          format: 'xlsx',
          rows: r.rows.length,
        },
        summary: { ...base, totals: r.totals, gaps: r.gaps, notes, employer },
      };
    } catch (err) {
      if (!forSummary || !(err instanceof StatutoryDataMissingError)) throw err;
      return blocked(base, err, 'esiIpNumber', notes, employer);
    }
  }

  private async tdsQuarterly(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'tds-quarterly' }>,
  ): Promise<BuiltReturn> {
    const rule = tdsRuleOr422(query.taxYear);
    if (query.part === 'salary-details' && query.quarter !== 'Q4') {
      throw new AppError('Salary details are for Q4 only', 'VALIDATION_ERROR', 400);
    }
    const months = quarterMonths(query.taxYear, query.quarter);
    const quarter = await this.requirePosted(tenantId, months);
    const profiles = await this.profiles(tenantId);
    const settings = await this.settings(tenantId, lastDayOf(months[2]!));
    const formName = `${rule.quarterlyForm === '24Q' ? 'Form 24Q' : rule.quarterlyForm} (${rule.act}, s.${rule.salarySection}) quarterly data`;
    const employer = {
      tan: settings?.settings.tds?.tan ?? null,
      deductorName: settings?.settings.tds?.deductorName ?? null,
    };
    const notes = [
      'Data for the Return Preparation Utility; not an FVU file.',
      'Challan details are not held.',
      'Date of payment is the last day of the month (actual payment dates are not held).',
      'File with your own TRACES / e-filing login.',
    ];
    if (!employer.tan) notes.push('TAN not set in statutory settings');
    if (query.part === 'salary-details') {
      const year = await this.postedIn(tenantId, taxYearMonths(query.taxYear));
      const declarations = await this.declarations(tenantId, query.taxYear);
      const d = buildSalaryDetails(query.taxYear, year, profiles, declarations);
      return {
        file: {
          bytes: xlsx(
            TDS_SALARY_DETAIL_FIELDS,
            d.rows.map(salaryDetailCells),
            'Salary details',
            TDS_SALARY_DETAIL_FIELDS.map((_, i) => i >= 3 && i <= 18),
          ),
          contentType: XLSX,
          filename: filenameFor('tds-quarterly', periodOf(query), 'xlsx', '_salary-details'),
          format: 'xlsx',
          rows: d.rows.length,
        },
        summary: {
          ...summaryBase(
            TDS_QUARTERLY_FORMAT,
            query,
            year.map((m) => m.runId),
            formName,
          ),
          totals: {
            employees: d.rows.length,
            taxPayable: rupees(d.rows.reduce((a, r) => a + (r.annual.taxPayableCents ?? 0), 0)),
            tds: rupees(d.rows.reduce((a, r) => a + r.annual.tdsDeductedCents, 0)),
          },
          gaps: d.gaps,
          notes,
          employer,
        },
      };
    }
    const r = buildTdsDeductees(quarter, profiles);
    return {
      file: {
        bytes: xlsx(
          TDS_DEDUCTEE_FIELDS,
          r.rows.map((x) => [
            x.pan,
            x.name,
            x.month,
            String(rupees(x.amountPaidCents)),
            String(rupees(x.tdsCents)),
            x.paymentDate,
            x.regime,
          ]),
          'Deductees',
          [false, false, false, true, true, false, false],
        ),
        contentType: XLSX,
        filename: filenameFor('tds-quarterly', periodOf(query), 'xlsx', '_deductees'),
        format: 'xlsx',
        rows: r.rows.length,
      },
      summary: {
        ...summaryBase(
          TDS_QUARTERLY_FORMAT,
          query,
          quarter.map((m) => m.runId),
          formName,
        ),
        totals: r.totals,
        gaps: r.gaps,
        notes,
        employer,
      },
    };
  }

  private async declarations(
    tenantId: string,
    taxYear: string,
  ): Promise<Map<string, StaffTaxDeclaration>> {
    return new Map(
      (await this.statutoryStore.listDeclarations(tenantId, taxYear)).map((d) => [d.staffId, d]),
    );
  }

  private async form130(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'form-130-part-b' }>,
  ): Promise<BuiltReturn> {
    const rule = tdsRuleOr422(query.taxYear);
    const months = taxYearMonths(query.taxYear);
    const year = await this.postedIn(tenantId, months);
    const profiles = await this.profiles(tenantId);
    const declarations = await this.declarations(tenantId, query.taxYear);
    const settings = await this.settings(tenantId, lastDayOf(months[11]!));
    const d = buildSalaryDetails(query.taxYear, year, profiles, declarations);
    const rows = query.staffId ? d.rows.filter((r) => r.staffId === query.staffId) : d.rows;
    if (rows.length === 0) {
      throw new AppError(
        `No posted payroll with statutory deductions in ${query.taxYear}${query.staffId ? ' for this staff member' : ''}`,
        'NOT_FOUND',
        404,
      );
    }
    const ctx = {
      taxYear: query.taxYear,
      certificateForm: rule.certificateForm,
      act: rule.act,
      salarySection: rule.salarySection,
      deductorName: settings?.settings.tds?.deductorName ?? null,
      tan: settings?.settings.tds?.tan ?? null,
    };
    const notes = ['Part A must be downloaded from TRACES.'];
    if (!ctx.tan) notes.push('TAN not set in statutory settings');
    return {
      file: {
        bytes: buildForm130PartB(rows, ctx),
        contentType: 'application/pdf',
        filename: filenameFor(
          'form-130-part-b',
          query.taxYear,
          'pdf',
          query.staffId ? `_${query.staffId}` : '',
        ),
        format: 'pdf',
        rows: rows.length,
      },
      summary: {
        ...summaryBase(
          FORM130_PART_B_FORMAT,
          query,
          year.map((m) => m.runId),
          form130Title(ctx),
        ),
        totals: {
          employees: rows.length,
          monthsPosted: year.length,
          taxPayable: rupees(rows.reduce((a, r) => a + (r.annual.taxPayableCents ?? 0), 0)),
          tds: rupees(rows.reduce((a, r) => a + r.annual.tdsDeductedCents, 0)),
        },
        gaps: d.gaps.filter((g) => rows.some((r) => r.staffId === g.staffId)),
        notes,
        employer: { tan: ctx.tan, deductorName: ctx.deductorName },
      },
    };
  }

  private async gratuity(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'gratuity-provision' }>,
  ): Promise<BuiltReturn> {
    datedRuleOr422('gratuity', query.asOf);
    const staff = await this.staffService.listAll(tenantId);
    const contracts = await this.hrStore.listContracts(tenantId);
    const byStaff = new Map<string, StaffContractRecord[]>();
    for (const c of contracts) byStaff.set(c.staffId, [...(byStaff.get(c.staffId) ?? []), c]);
    const gaps: ReturnGap[] = [];
    const rows: Array<{
      staffId: string;
      name: string;
      start: string;
      type: string;
      wagesCents: number | null;
      g: GratuityResult;
    }> = [];
    for (const s of [...staff].sort((a, b) => a.id.localeCompare(b.id))) {
      const off = readOffboardMeta(s.customData);
      if (off && off.effectiveDate < query.asOf) continue;
      const mine = (byStaff.get(s.id) ?? []).filter(
        (c) => c.status !== 'draft' && c.startDate <= query.asOf,
      );
      if (mine.length === 0) continue;
      const start = mine.reduce((a, c) => (c.startDate < a ? c.startDate : a), mine[0]!.startDate);
      const current =
        pickContractForMonth(mine, query.asOf, query.asOf) ??
        [...mine].sort((a, b) => b.startDate.localeCompare(a.startDate))[0]!;
      const g = computeGratuity({
        asOf: query.asOf,
        serviceStart: start,
        contractType: current.contractType,
        monthlyWagesCents: current.basicDaCents ?? null,
      });
      if (g.accruedCents === null) {
        gaps.push({
          staffId: s.id,
          field: 'basicDaCents',
          reason: 'Basic + DA not entered on the contract',
        });
      }
      rows.push({
        staffId: s.id,
        name: `${s.firstName} ${s.lastName}`.trim(),
        start,
        type: current.contractType,
        wagesCents: current.basicDaCents ?? null,
        g,
      });
    }
    const n = (c: number | null) => (c === null ? '' : String(rupees(c)));
    const cells = rows.map((r) => [
      r.name,
      r.start,
      r.type,
      `${r.g.years}y ${r.g.months}m ${r.g.days}d`,
      String(r.g.yearsCounted),
      r.g.eligible ? 'Y' : 'N',
      n(r.wagesCents),
      n(r.g.accruedCents),
      n(r.g.payableCents),
      r.g.notes.join('; '),
    ]);
    cells.push([
      `${REGISTER_NOTE}; simple liability estimate, not an actuarial valuation`,
      ...GRATUITY_PROVISION_FORMAT.fields.slice(1).map(() => ''),
    ]);
    const sum = (k: 'accruedCents' | 'payableCents') =>
      rupees(rows.reduce((a, r) => a + (r.g[k] ?? 0), 0));
    return {
      file: {
        bytes: xlsx(GRATUITY_PROVISION_FORMAT.fields, cells, 'Gratuity provision', [
          false,
          false,
          false,
          false,
          true,
          false,
          true,
          true,
          true,
          false,
        ]),
        contentType: XLSX,
        filename: filenameFor('gratuity-provision', query.asOf, 'xlsx'),
        format: 'xlsx',
        rows: rows.length,
      },
      summary: {
        ...summaryBase(GRATUITY_PROVISION_FORMAT, query, []),
        totals: {
          employees: rows.length,
          eligible: rows.filter((r) => r.g.eligible).length,
          accrued: sum('accruedCents'),
          payable: sum('payableCents'),
        },
        gaps,
        notes: [
          'Simple liability estimate, not an actuarial valuation.',
          'Service is counted from the earliest contract start; breaks in service are not detected.',
        ],
      },
    };
  }

  private async bonus(
    tenantId: string,
    query: Extract<PayrollReturnQuery, { kind: 'bonus-register' }>,
  ): Promise<BuiltReturn> {
    const months = taxYearMonths(query.financialYear);
    const yearEnd = lastDayOf(months[11]!);
    datedRuleOr422('bonus', yearEnd);
    const settings = await this.settings(tenantId, yearEnd);
    const cfg = bonusConfig(settings?.settings ?? null, yearEnd);
    const year = await this.postedIn(tenantId, months);
    const contracts = await this.hrStore.listContracts(tenantId);
    const byStaff = new Map<string, StaffContractRecord[]>();
    for (const c of contracts) byStaff.set(c.staffId, [...(byStaff.get(c.staffId) ?? []), c]);
    const people = new Map<
      string,
      { name: string; months: Array<Parameters<typeof computeBonus>[0]['months'][number]> }
    >();
    for (const pm of year) {
      const from = `${pm.month}-01`;
      const to = lastDayOf(pm.month);
      for (const r of pm.rows) {
        const c = pickContractForMonth(byStaff.get(r.staffId) ?? [], from, to);
        const e = people.get(r.staffId) ?? { name: r.name, months: [] };
        e.name = r.name;
        e.months.push({
          month: pm.month,
          payableDays: r.payableDays,
          daysInMonth: calendarDaysInMonth(pm.month),
          basicDaCents: c?.basicDaCents ?? null,
        });
        people.set(r.staffId, e);
      }
    }
    const rows: BonusRow[] = [...people]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([staffId, e]) => computeBonus({ staffId, name: e.name, months: e.months }, cfg));
    const gaps: ReturnGap[] = rows
      .filter((r) => r.notes.some((n) => n.startsWith('Basic + DA not entered')))
      .map((r) => ({
        staffId: r.staffId,
        field: 'basicDaCents',
        reason: 'Basic + DA not entered on a contract',
      }));
    const cells = rows.map((r) => [
      r.name,
      String(r.monthsPosted),
      String(r.daysWorked),
      String(r.monthsCounted),
      String(rupees(r.salaryForBonusCents)),
      String(r.ratePercent),
      String(rupees(r.bonusCents)),
      r.eligible ? 'Y' : 'N',
      r.notes.join('; '),
    ]);
    cells.push([REGISTER_NOTE, ...BONUS_REGISTER_FORMAT.fields.slice(1).map(() => '')]);
    return {
      file: {
        bytes: xlsx(BONUS_REGISTER_FORMAT.fields, cells, 'Bonus register', [
          false,
          true,
          true,
          true,
          true,
          true,
          true,
          false,
          false,
        ]),
        contentType: XLSX,
        filename: filenameFor('bonus-register', query.financialYear, 'xlsx'),
        format: 'xlsx',
        rows: rows.length,
      },
      summary: {
        ...summaryBase(
          BONUS_REGISTER_FORMAT,
          query,
          year.map((m) => m.runId),
        ),
        totals: {
          employees: rows.length,
          eligible: rows.filter((r) => r.eligible).length,
          monthsPosted: year.length,
          bonus: rupees(rows.reduce((a, r) => a + r.bonusCents, 0)),
        },
        gaps,
        notes: [
          `${year.length} of 12 months posted.`,
          `Rate ${cfg.ratePercent}% on salary capped at Rs ${rupees(cfg.calculationCeilingCents)} a month (school settings).`,
          'Allocable surplus, set-on/set-off and the Rs 100 minimum are not computed.',
        ],
      },
    };
  }
}

function blocked(
  base: Omit<ReturnSummary, 'totals' | 'gaps' | 'notes'>,
  err: StatutoryDataMissingError,
  field: string,
  notes: string[],
  employer: Record<string, string | null>,
): BuiltReturn {
  const ids = (err.errors ?? []).map((e) => e.message);
  return {
    file: {
      bytes: Buffer.alloc(0),
      contentType: 'text/plain',
      filename: '',
      format: 'txt',
      rows: 0,
    },
    summary: {
      ...base,
      totals: {},
      gaps: ids.map((staffId) => ({ staffId, field, reason: 'required for the upload file' })),
      notes,
      employer,
      fileBlocked: err.message,
    },
  };
}
