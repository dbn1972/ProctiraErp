/**
 * G-918 staff HR persistence: contracts, qualifications, daily attendance.
 * In-memory map for unit tests / no DATABASE_URL; Postgres via pg-hr-ops-store.
 */
import { ConflictError } from '@proctira/common';

/**
 * PRC-M368: an unreversed posted payroll run already exists for the tenant and
 * month, found by the pre-check or raised by the 246 partial unique index (23505)
 * when a concurrent post won the race. HTTP 409.
 */
export class PayrollRunAlreadyPostedError extends ConflictError {
  constructor(month: string) {
    super(
      `staff_payroll_runs posted export already exists for ${month}; reverse and replace instead of overwrite`,
    );
    this.name = 'PayrollRunAlreadyPostedError';
  }
}
/**
 * AIT-T03-002: a concurrent reverse-and-replace already reversed or replaced the
 * month's current run (db/sql/083 reverses_once / db/sql/334 replaces_once unique
 * indexes). HTTP 409; retry against the new current run.
 */
export class PayrollReplaceConflictError extends ConflictError {
  constructor(month: string) {
    super(
      `staff_payroll_runs current run for ${month} was already reversed or replaced by a concurrent correction; retry`,
    );
    this.name = 'PayrollReplaceConflictError';
  }
}
export type StaffContractType = 'permanent' | 'probation' | 'fixed_term' | 'visiting' | 'intern';
export type StaffContractStatus = 'draft' | 'active' | 'expired' | 'terminated';
export type StaffAttendanceStatus = 'present' | 'absent' | 'leave' | 'half_day';

export interface StaffContractRecord {
  id: string;
  tenantId: string;
  staffId: string;
  contractType: StaffContractType;
  startDate: string;
  endDate: string | null;
  salaryBand: string;
  /** W2-HR-01: monthly gross pay in integer cents (0 if unset). */
  monthlyGrossCents: number;
  /** PR-B6 (db/sql/385): monthly Basic + DA, the EPF wage base; null/absent = not entered. */
  basicDaCents?: number | null;
  status: StaffContractStatus;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StaffQualificationRecord {
  id: string;
  tenantId: string;
  staffId: string;
  degree: string;
  institution: string;
  year: number;
  verified: boolean;
  documentRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StaffAttendanceRecord {
  id: string;
  tenantId: string;
  staffId: string;
  date: string;
  status: StaffAttendanceStatus;
  notes: string | null;
  markedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StaffPayrollExportRecord {
  tenantId: string;
  month: string;
  runId: string;
  filename: string;
  csv: string;
  rowsJson: string;
  trialBalanceJson: string;
  grossCents: number;
  deductionsCents: number;
  netCents: number;
  createdAt: Date;
  /** W1-DATA-07: posted | reversal */
  status?: 'posted' | 'reversal';
  /** When status=reversal, the posted run this reverses. */
  reversesRunId?: string | null;
  /** When status=posted after a correction, the prior posted run this replaces. */
  replacesRunId?: string | null;
}

/** PRC-M379: bounded list window for HR list endpoints. */
export interface PageWindow {
  limit: number;
  offset: number;
}

export interface PagedRows<T> {
  rows: T[];
  total: number;
}

export function pageSlice<T>(all: readonly T[], window: PageWindow): PagedRows<T> {
  return { rows: all.slice(window.offset, window.offset + window.limit), total: all.length };
}

export type AttendanceListFilter = { date?: string; staffId?: string; from?: string; to?: string };

export interface StaffHrStore {
  createContract(record: StaffContractRecord): Promise<StaffContractRecord>;
  /**
   * PRC-L153/L246: insert a contract on a caller-supplied transaction executor (same DB
   * transaction as the staff row). Only SQL-backed stores implement this.
   */
  createContractOn?(
    executor: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
    record: StaffContractRecord,
  ): Promise<StaffContractRecord>;
  listContracts(tenantId: string, staffId?: string): Promise<StaffContractRecord[]>;
  /** PRC-M379: windowed list with total (HTTP list endpoints). */
  listContractsPage(
    tenantId: string,
    staffId: string | undefined,
    window: PageWindow,
  ): Promise<PagedRows<StaffContractRecord>>;
  findContract(tenantId: string, id: string): Promise<StaffContractRecord | null>;
  updateContract(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        StaffContractRecord,
        | 'contractType'
        | 'startDate'
        | 'endDate'
        | 'salaryBand'
        | 'monthlyGrossCents'
        | 'basicDaCents'
        | 'status'
        | 'notes'
      >
    >,
  ): Promise<StaffContractRecord | null>;

  createQualification(record: StaffQualificationRecord): Promise<StaffQualificationRecord>;
  listQualifications(tenantId: string, staffId?: string): Promise<StaffQualificationRecord[]>;
  listQualificationsPage(
    tenantId: string,
    staffId: string | undefined,
    window: PageWindow,
  ): Promise<PagedRows<StaffQualificationRecord>>;
  findQualification(tenantId: string, id: string): Promise<StaffQualificationRecord | null>;
  updateQualification(
    tenantId: string,
    id: string,
    patch: Partial<Pick<StaffQualificationRecord, 'verified' | 'documentRef'>>,
  ): Promise<StaffQualificationRecord | null>;

  upsertAttendance(record: StaffAttendanceRecord): Promise<StaffAttendanceRecord>;
  /** PRC-L153: upsert many marks for one tenant atomically (single statement in PG). */
  upsertAttendanceBulk(records: StaffAttendanceRecord[]): Promise<StaffAttendanceRecord[]>;
  listAttendance(
    tenantId: string,
    filter: { date?: string; staffId?: string; from?: string; to?: string },
  ): Promise<StaffAttendanceRecord[]>;
  listAttendancePage(
    tenantId: string,
    filter: AttendanceListFilter,
    window: PageWindow,
  ): Promise<PagedRows<StaffAttendanceRecord>>;
  findAttendance(
    tenantId: string,
    staffId: string,
    date: string,
  ): Promise<StaffAttendanceRecord | null>;

  /** Current (unreversed) posted export for the month, if any. */
  findPayrollExport(tenantId: string, month: string): Promise<StaffPayrollExportRecord | null>;
  /**
   * Insert a posted payroll export. Fails if an unreversed posted run already
   * exists for the month — use {@link reverseAndReplacePayrollExport}.
   */
  savePayrollExport(record: StaffPayrollExportRecord): Promise<StaffPayrollExportRecord>;
  /**
   * W1-DATA-07: append a reversal of the current posted run, then insert the
   * replacement posted run (never UPDATE posted money/artifact columns).
   */
  reverseAndReplacePayrollExport(
    replacement: StaffPayrollExportRecord,
  ): Promise<StaffPayrollExportRecord>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryStaffHrStore implements StaffHrStore {
  private readonly contracts = new Map<string, StaffContractRecord>();
  private readonly qualifications = new Map<string, StaffQualificationRecord>();
  private readonly attendance = new Map<string, StaffAttendanceRecord>();
  /** All payroll runs (posted + reversal), keyed by runId. */
  private readonly payrollExports = new Map<string, StaffPayrollExportRecord>();

  private attendanceKey(tenantId: string, staffId: string, date: string): string {
    return `${tenantId}:${staffId}:${date}`;
  }

  private isReversed(runId: string): boolean {
    for (const row of this.payrollExports.values()) {
      if (row.status === 'reversal' && row.reversesRunId === runId) return true;
    }
    return false;
  }

  async createContract(record: StaffContractRecord): Promise<StaffContractRecord> {
    this.contracts.set(record.id, clone(record));
    return clone(record);
  }

  async listContractsPage(tenantId: string, staffId: string | undefined, window: PageWindow) {
    return pageSlice(await this.listContracts(tenantId, staffId), window);
  }

  async listQualificationsPage(tenantId: string, staffId: string | undefined, window: PageWindow) {
    return pageSlice(await this.listQualifications(tenantId, staffId), window);
  }

  async listAttendancePage(tenantId: string, filter: AttendanceListFilter, window: PageWindow) {
    return pageSlice(await this.listAttendance(tenantId, filter), window);
  }

  async listContracts(tenantId: string, staffId?: string): Promise<StaffContractRecord[]> {
    return [...this.contracts.values()]
      .filter((row) => row.tenantId === tenantId && (!staffId || row.staffId === staffId))
      .sort((a, b) => b.startDate.localeCompare(a.startDate))
      .map((row) => clone(row));
  }

  async findContract(tenantId: string, id: string): Promise<StaffContractRecord | null> {
    const row = this.contracts.get(id);
    return row && row.tenantId === tenantId ? clone(row) : null;
  }

  async updateContract(
    tenantId: string,
    id: string,
    patch: Partial<
      Pick<
        StaffContractRecord,
        | 'contractType'
        | 'startDate'
        | 'endDate'
        | 'salaryBand'
        | 'monthlyGrossCents'
        | 'basicDaCents'
        | 'status'
        | 'notes'
      >
    >,
  ): Promise<StaffContractRecord | null> {
    const row = this.contracts.get(id);
    if (!row || row.tenantId !== tenantId) return null;
    const updated: StaffContractRecord = { ...row, ...patch, updatedAt: new Date() };
    this.contracts.set(id, updated);
    return clone(updated);
  }

  async createQualification(record: StaffQualificationRecord): Promise<StaffQualificationRecord> {
    this.qualifications.set(record.id, clone(record));
    return clone(record);
  }

  async listQualifications(
    tenantId: string,
    staffId?: string,
  ): Promise<StaffQualificationRecord[]> {
    return [...this.qualifications.values()]
      .filter((row) => row.tenantId === tenantId && (!staffId || row.staffId === staffId))
      .sort((a, b) => b.year - a.year)
      .map((row) => clone(row));
  }

  async findQualification(tenantId: string, id: string): Promise<StaffQualificationRecord | null> {
    const row = this.qualifications.get(id);
    return row && row.tenantId === tenantId ? clone(row) : null;
  }

  async updateQualification(
    tenantId: string,
    id: string,
    patch: Partial<Pick<StaffQualificationRecord, 'verified' | 'documentRef'>>,
  ): Promise<StaffQualificationRecord | null> {
    const row = this.qualifications.get(id);
    if (!row || row.tenantId !== tenantId) return null;
    const updated: StaffQualificationRecord = { ...row, ...patch, updatedAt: new Date() };
    this.qualifications.set(id, updated);
    return clone(updated);
  }

  async upsertAttendanceBulk(records: StaffAttendanceRecord[]): Promise<StaffAttendanceRecord[]> {
    const out: StaffAttendanceRecord[] = [];
    for (const record of records) out.push(await this.upsertAttendance(record));
    return out;
  }

  async upsertAttendance(record: StaffAttendanceRecord): Promise<StaffAttendanceRecord> {
    const key = this.attendanceKey(record.tenantId, record.staffId, record.date);
    const existing = [...this.attendance.values()].find(
      (row) =>
        row.tenantId === record.tenantId &&
        row.staffId === record.staffId &&
        row.date === record.date,
    );
    if (existing) {
      const updated: StaffAttendanceRecord = {
        ...existing,
        status: record.status,
        notes: record.notes,
        // PRC-M123: re-saving an unchanged status keeps the original recorder.
        markedBy: existing.status === record.status ? existing.markedBy : record.markedBy,
        updatedAt: new Date(),
      };
      this.attendance.set(existing.id, updated);
      this.attendance.delete(key);
      return clone(updated);
    }
    this.attendance.set(record.id, clone(record));
    return clone(record);
  }

  async listAttendance(
    tenantId: string,
    filter: { date?: string; staffId?: string; from?: string; to?: string },
  ): Promise<StaffAttendanceRecord[]> {
    return [...this.attendance.values()]
      .filter((row) => {
        if (row.tenantId !== tenantId) return false;
        if (filter.staffId && row.staffId !== filter.staffId) return false;
        if (filter.date && row.date !== filter.date) return false;
        if (filter.from && row.date < filter.from) return false;
        if (filter.to && row.date > filter.to) return false;
        return true;
      })
      .sort((a, b) => a.date.localeCompare(b.date) || a.staffId.localeCompare(b.staffId))
      .map((row) => clone(row));
  }

  async findAttendance(
    tenantId: string,
    staffId: string,
    date: string,
  ): Promise<StaffAttendanceRecord | null> {
    const row = [...this.attendance.values()].find(
      (item) => item.tenantId === tenantId && item.staffId === staffId && item.date === date,
    );
    return row ? clone(row) : null;
  }

  async findPayrollExport(
    tenantId: string,
    month: string,
  ): Promise<StaffPayrollExportRecord | null> {
    const posted = [...this.payrollExports.values()]
      .filter(
        (row) =>
          row.tenantId === tenantId &&
          row.month === month &&
          (row.status ?? 'posted') === 'posted' &&
          !this.isReversed(row.runId),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const row = posted[0];
    return row ? clone(row) : null;
  }

  async savePayrollExport(record: StaffPayrollExportRecord): Promise<StaffPayrollExportRecord> {
    const existing = await this.findPayrollExport(record.tenantId, record.month);
    if (existing) throw new PayrollRunAlreadyPostedError(record.month);
    const stored: StaffPayrollExportRecord = {
      ...clone(record),
      status: 'posted',
      reversesRunId: null,
      replacesRunId: record.replacesRunId ?? null,
    };
    this.payrollExports.set(stored.runId, stored);
    return clone(stored);
  }

  async reverseAndReplacePayrollExport(
    replacement: StaffPayrollExportRecord,
  ): Promise<StaffPayrollExportRecord> {
    const current = await this.findPayrollExport(replacement.tenantId, replacement.month);
    if (!current) {
      return this.savePayrollExport(replacement);
    }
    const reversalId = `rev-${current.runId}`;
    const reversal: StaffPayrollExportRecord = {
      tenantId: current.tenantId,
      month: current.month,
      runId: reversalId,
      filename: current.filename,
      csv: current.csv,
      rowsJson: current.rowsJson,
      trialBalanceJson: current.trialBalanceJson,
      grossCents: current.grossCents,
      deductionsCents: current.deductionsCents,
      netCents: current.netCents,
      createdAt: new Date(),
      status: 'reversal',
      reversesRunId: current.runId,
      replacesRunId: null,
    };
    this.payrollExports.set(reversal.runId, reversal);
    const stored: StaffPayrollExportRecord = {
      ...clone(replacement),
      status: 'posted',
      reversesRunId: null,
      replacesRunId: current.runId,
    };
    this.payrollExports.set(stored.runId, stored);
    return clone(stored);
  }
}
