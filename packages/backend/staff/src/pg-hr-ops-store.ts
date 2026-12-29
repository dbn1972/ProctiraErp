import { randomUUID } from 'node:crypto';

import {
  createDatabaseSchemaReadinessCheck,
  withPgTenant,
  type PgQueryable,
} from '@proctira/database';

import type {
  AttendanceListFilter,
  PagedRows,
  PageWindow,
  StaffAttendanceRecord,
  StaffAttendanceStatus,
  StaffContractRecord,
  StaffContractStatus,
  StaffContractType,
  StaffHrStore,
  StaffPayrollExportRecord,
  StaffQualificationRecord,
} from './hr-store.js';
import { PayrollReplaceConflictError, PayrollRunAlreadyPostedError } from './hr-store.js';

export type PgHrOpsPool = PgQueryable & { connect?: unknown };

const ensureStaffHrSchemaReady = createDatabaseSchemaReadinessCheck(
  'staff HR operations',
  'staffHrOps',
);

export async function ensureStaffHrSchema(pool: PgHrOpsPool): Promise<void> {
  await ensureStaffHrSchemaReady(pool);
}

function toDateStr(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function mapContract(row: Record<string, unknown>): StaffContractRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    contractType: String(row.contract_type) as StaffContractType,
    startDate: toDateStr(row.start_date),
    endDate: row.end_date == null ? null : toDateStr(row.end_date),
    salaryBand: String(row.salary_band ?? ''),
    monthlyGrossCents: Number(row.monthly_gross_cents ?? 0),
    basicDaCents: row.basic_da_cents == null ? null : Number(row.basic_da_cents),
    status: String(row.status) as StaffContractStatus,
    notes: row.notes == null ? null : String(row.notes),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapQualification(row: Record<string, unknown>): StaffQualificationRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    degree: String(row.degree),
    institution: String(row.institution),
    year: Number(row.year),
    verified: Boolean(row.verified),
    documentRef: row.document_ref == null ? null : String(row.document_ref),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapAttendance(row: Record<string, unknown>): StaffAttendanceRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    date: toDateStr(row.attendance_date),
    status: String(row.status) as StaffAttendanceStatus,
    notes: row.notes == null ? null : String(row.notes),
    markedBy: row.marked_by == null ? null : String(row.marked_by),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapPayrollExport(row: Record<string, unknown>, month: string): StaffPayrollExportRecord {
  return {
    tenantId: String(row.tenant_id),
    month: String(row.month),
    runId: String(row.id),
    filename: `payroll-${month}.csv`,
    csv: String(row.csv_artifact),
    rowsJson: row.lines_json == null ? '[]' : JSON.stringify(row.lines_json),
    trialBalanceJson:
      row.trial_balance_json == null ? '{}' : JSON.stringify(row.trial_balance_json),
    grossCents: Number(row.gross_cents),
    deductionsCents: Number(row.deductions_cents),
    netCents: Number(row.net_cents),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
    status: String(row.status) === 'reversal' ? 'reversal' : 'posted',
    reversesRunId: row.reverses_run_id == null ? null : String(row.reverses_run_id),
    replacesRunId: row.replaces_run_id == null ? null : String(row.replaces_run_id),
  };
}

/** db/sql/334 (replaces 246's index): one original posted run per tenant and month. */
const PAYROLL_POSTED_ONCE_INDEX = 'staff_payroll_runs_original_posted_once_uidx';
/** AIT-T03-002: each run is reversed (083) and replaced (334) at most once. */
const PAYROLL_REPLACE_CHAIN_INDEXES = new Set([
  'staff_payroll_runs_reverses_once_uidx',
  'staff_payroll_runs_replaces_once_uidx',
]);

/**
 * PRC-M368: the pre-check in savePayrollExport is a read; two concurrent posts can
 * both pass it. The 334 partial unique index rejects the loser with 23505, which
 * becomes the same typed conflict the pre-check raises (HTTP 409).
 */
async function insertPostedRunOnce<T>(month: string, insert: Promise<T>): Promise<T> {
  try {
    return await insert;
  } catch (err) {
    const pgErr = err as { code?: string; constraint?: string } | null;
    if (pgErr?.code === '23505' && pgErr.constraint === PAYROLL_POSTED_ONCE_INDEX) {
      throw new PayrollRunAlreadyPostedError(month);
    }
    throw err;
  }
}

/**
 * AIT-T03-002: two concurrent corrections both read the same current run; the
 * loser's reversal or replacement insert hits a chain index (23505), which becomes
 * a typed 409 instead of a raw database error.
 */
async function insertReplaceChainRow<T>(month: string, insert: Promise<T>): Promise<T> {
  try {
    return await insert;
  } catch (err) {
    const pgErr = err as { code?: string; constraint?: string } | null;
    if (
      pgErr?.code === '23505' &&
      pgErr.constraint !== undefined &&
      PAYROLL_REPLACE_CHAIN_INDEXES.has(pgErr.constraint)
    ) {
      throw new PayrollReplaceConflictError(month);
    }
    throw err;
  }
}

/**
 * AIT-T13-011: one staff_payroll_lines row per register row of a posted run, in
 * the same transaction as the run, so per-staff payroll history readers
 * (PRC-L157 dependent count, privacy tenant-data registry) see the run. A
 * reversal run's lines stay on the run it reverses.
 */
async function insertPayrollLines(
  client: PgQueryable,
  record: Pick<StaffPayrollExportRecord, 'tenantId' | 'runId' | 'rowsJson'>,
): Promise<void> {
  const rows = JSON.parse(record.rowsJson) as Array<{
    staffId: string;
    salaryBand?: string;
    daysPresent?: number;
    leaveDays?: number;
    absentDays?: number;
    payableDays?: number;
    grossCents: number;
    deductionsCents: number;
    netCents: number;
  }>;
  if (rows.length === 0) return;
  await client.query(
    `INSERT INTO staff_payroll_lines (
       id, tenant_id, run_id, staff_id, salary_band, days_present, leave_days, absent_days,
       payable_days, gross_cents, deductions_cents, net_cents
     )
     SELECT id, $1::uuid, $2::uuid, staff_id, salary_band, days_present, leave_days, absent_days,
            payable_days, gross_cents, deductions_cents, net_cents
       FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[], $8::int[],
                   $9::numeric[], $10::bigint[], $11::bigint[], $12::bigint[])
            AS l(id, staff_id, salary_band, days_present, leave_days, absent_days,
                 payable_days, gross_cents, deductions_cents, net_cents)`,
    [
      record.tenantId,
      record.runId,
      rows.map(() => randomUUID()),
      rows.map((r) => r.staffId),
      rows.map((r) => r.salaryBand ?? ''),
      rows.map((r) => r.daysPresent ?? 0),
      rows.map((r) => r.leaveDays ?? 0),
      rows.map((r) => r.absentDays ?? 0),
      rows.map((r) => r.payableDays ?? 0),
      rows.map((r) => r.grossCents),
      rows.map((r) => r.deductionsCents),
      rows.map((r) => r.netCents),
    ],
  );
}

async function selectCurrentPayrollExport(
  client: PgQueryable,
  tenantId: string,
  month: string,
): Promise<StaffPayrollExportRecord | null> {
  const { rows } = await client.query(
    `SELECT id, tenant_id, month, status, gross_cents, deductions_cents, net_cents,
            csv_artifact, trial_balance_json, lines_json, created_at,
            reverses_run_id, replaces_run_id
     FROM staff_payroll_runs p
     WHERE tenant_id = $1
       AND month = $2
       AND status = 'posted'
       AND csv_artifact IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM staff_payroll_runs r
         WHERE r.reverses_run_id = p.id AND r.status = 'reversal'
       )
     ORDER BY created_at DESC
     LIMIT 1`,
    [tenantId, month],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  return row ? mapPayrollExport(row, month) : null;
}

async function insertContract(
  client: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  record: StaffContractRecord,
): Promise<StaffContractRecord> {
  const { rows } = await client.query(
    `INSERT INTO staff_contracts (
       id, tenant_id, staff_id, contract_type, start_date, end_date, salary_band,
       monthly_gross_cents, status, notes, created_at, updated_at, basic_da_cents
     ) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::date,$6::date,$7,$8::bigint,$9,$10,
               $11::timestamptz,$12::timestamptz,$13::bigint)
     RETURNING *`,
    [
      record.id,
      record.tenantId,
      record.staffId,
      record.contractType,
      record.startDate,
      record.endDate,
      record.salaryBand,
      record.monthlyGrossCents,
      record.status,
      record.notes,
      record.createdAt,
      record.updatedAt,
      record.basicDaCents ?? null,
    ],
  );
  return mapContract(rows[0] as Record<string, unknown>);
}

/** PRC-M379: shared WHERE builders (parameterized; table/order are constants). */
function staffFilter(tenantId: string, staffId?: string): { where: string; values: unknown[] } {
  return staffId
    ? { where: 'tenant_id = $1 AND staff_id = $2', values: [tenantId, staffId] }
    : { where: 'tenant_id = $1', values: [tenantId] };
}

function attendanceFilter(
  tenantId: string,
  filter: AttendanceListFilter,
): { where: string; values: unknown[] } {
  const clauses = ['tenant_id = $1'];
  const values: unknown[] = [tenantId];
  let i = 2;
  if (filter.date) {
    clauses.push(`attendance_date = $${i++}::date`);
    values.push(filter.date);
  }
  if (filter.staffId) {
    clauses.push(`staff_id = $${i++}`);
    values.push(filter.staffId);
  }
  if (filter.from) {
    clauses.push(`attendance_date >= $${i++}::date`);
    values.push(filter.from);
  }
  if (filter.to) {
    clauses.push(`attendance_date <= $${i++}::date`);
    values.push(filter.to);
  }
  return { where: clauses.join(' AND '), values };
}

type PagedTable = 'staff_contracts' | 'staff_qualifications' | 'staff_hr_attendance';

async function pagedSelect<T>(
  client: PgQueryable,
  table: PagedTable,
  where: string,
  orderBy: string,
  values: unknown[],
  window: PageWindow,
  map: (row: Record<string, unknown>) => T,
): Promise<PagedRows<T>> {
  const count = await client.query(
    `SELECT COUNT(*)::int AS total FROM ${table} WHERE ${where}`,
    values,
  );
  const n = values.length;
  const { rows } = await client.query(
    `SELECT * FROM ${table} WHERE ${where} ORDER BY ${orderBy} LIMIT $${n + 1} OFFSET $${n + 2}`,
    [...values, window.limit, window.offset],
  );
  const total = Number((count.rows[0] as { total?: unknown } | undefined)?.total ?? 0);
  return { rows: rows.map((row) => map(row as Record<string, unknown>)), total };
}

export class PgStaffHrStore implements StaffHrStore {
  constructor(private readonly pool: PgHrOpsPool) {}

  private run<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    return withPgTenant(this.pool as never, tenantId, fn);
  }

  async createContract(record: StaffContractRecord): Promise<StaffContractRecord> {
    await ensureStaffHrSchema(this.pool);
    return this.run(record.tenantId, (client) => insertContract(client, record));
  }

  async createContractOn(
    executor: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
    record: StaffContractRecord,
  ): Promise<StaffContractRecord> {
    await ensureStaffHrSchema(this.pool);
    return insertContract(executor, record);
  }

  async listContracts(tenantId: string, staffId?: string): Promise<StaffContractRecord[]> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = staffFilter(tenantId, staffId);
      const { rows } = await client.query(
        `SELECT * FROM staff_contracts WHERE ${where} ORDER BY start_date DESC`,
        values,
      );
      return rows.map((row) => mapContract(row as Record<string, unknown>));
    });
  }

  async listContractsPage(
    tenantId: string,
    staffId: string | undefined,
    window: PageWindow,
  ): Promise<PagedRows<StaffContractRecord>> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = staffFilter(tenantId, staffId);
      return pagedSelect(
        client,
        'staff_contracts',
        where,
        'start_date DESC, id',
        values,
        window,
        mapContract,
      );
    });
  }

  async findContract(tenantId: string, id: string): Promise<StaffContractRecord | null> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM staff_contracts WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [id, tenantId],
      );
      if (!rows[0]) return null;
      return mapContract(rows[0] as Record<string, unknown>);
    });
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
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      let i = 1;
      if (patch.contractType !== undefined) {
        sets.push(`contract_type = $${i++}`);
        values.push(patch.contractType);
      }
      if (patch.startDate !== undefined) {
        sets.push(`start_date = $${i++}::date`);
        values.push(patch.startDate);
      }
      if (patch.endDate !== undefined) {
        sets.push(`end_date = $${i++}::date`);
        values.push(patch.endDate);
      }
      if (patch.salaryBand !== undefined) {
        sets.push(`salary_band = $${i++}`);
        values.push(patch.salaryBand);
      }
      if (patch.monthlyGrossCents !== undefined) {
        sets.push(`monthly_gross_cents = $${i++}`);
        values.push(patch.monthlyGrossCents);
      }
      if (patch.basicDaCents !== undefined) {
        sets.push(`basic_da_cents = $${i++}::bigint`);
        values.push(patch.basicDaCents);
      }
      if (patch.status !== undefined) {
        sets.push(`status = $${i++}`);
        values.push(patch.status);
      }
      if (patch.notes !== undefined) {
        sets.push(`notes = $${i++}`);
        values.push(patch.notes);
      }
      if (sets.length === 0) {
        return this.findContract(tenantId, id);
      }
      sets.push(`updated_at = now()`);
      values.push(id, tenantId);
      const { rows } = await client.query(
        `UPDATE staff_contracts SET ${sets.join(', ')} WHERE id = $${i++} AND tenant_id = $${i} RETURNING *`,
        values,
      );
      if (!rows[0]) return null;
      return mapContract(rows[0] as Record<string, unknown>);
    });
  }

  async createQualification(record: StaffQualificationRecord): Promise<StaffQualificationRecord> {
    await ensureStaffHrSchema(this.pool);
    return this.run(record.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO staff_qualifications (
           id, tenant_id, staff_id, degree, institution, year, verified, document_ref, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [
          record.id,
          record.tenantId,
          record.staffId,
          record.degree,
          record.institution,
          record.year,
          record.verified,
          record.documentRef,
          record.createdAt,
          record.updatedAt,
        ],
      );
      return mapQualification(rows[0] as Record<string, unknown>);
    });
  }

  async listQualifications(
    tenantId: string,
    staffId?: string,
  ): Promise<StaffQualificationRecord[]> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = staffFilter(tenantId, staffId);
      const { rows } = await client.query(
        `SELECT * FROM staff_qualifications WHERE ${where} ORDER BY year DESC`,
        values,
      );
      return rows.map((row) => mapQualification(row as Record<string, unknown>));
    });
  }

  async listQualificationsPage(
    tenantId: string,
    staffId: string | undefined,
    window: PageWindow,
  ): Promise<PagedRows<StaffQualificationRecord>> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = staffFilter(tenantId, staffId);
      return pagedSelect(
        client,
        'staff_qualifications',
        where,
        'year DESC, id',
        values,
        window,
        mapQualification,
      );
    });
  }

  async findQualification(tenantId: string, id: string): Promise<StaffQualificationRecord | null> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM staff_qualifications WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [id, tenantId],
      );
      if (!rows[0]) return null;
      return mapQualification(rows[0] as Record<string, unknown>);
    });
  }

  async updateQualification(
    tenantId: string,
    id: string,
    patch: Partial<Pick<StaffQualificationRecord, 'verified' | 'documentRef'>>,
  ): Promise<StaffQualificationRecord | null> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      let i = 1;
      if (patch.verified !== undefined) {
        sets.push(`verified = $${i++}`);
        values.push(patch.verified);
      }
      if (patch.documentRef !== undefined) {
        sets.push(`document_ref = $${i++}`);
        values.push(patch.documentRef);
      }
      if (sets.length === 0) {
        return this.findQualification(tenantId, id);
      }
      sets.push(`updated_at = now()`);
      values.push(id, tenantId);
      const { rows } = await client.query(
        `UPDATE staff_qualifications SET ${sets.join(', ')} WHERE id = $${i++} AND tenant_id = $${i} RETURNING *`,
        values,
      );
      if (!rows[0]) return null;
      return mapQualification(rows[0] as Record<string, unknown>);
    });
  }

  /**
   * PRC-L153: one multi-row INSERT ... ON CONFLICT inside one tenant transaction, so a
   * 500-mark register either fully applies or not at all. Callers must pass one tenant.
   */
  async upsertAttendanceBulk(records: StaffAttendanceRecord[]): Promise<StaffAttendanceRecord[]> {
    if (records.length === 0) return [];
    const tenantId = records[0]!.tenantId;
    if (records.some((r) => r.tenantId !== tenantId)) {
      throw new Error('upsertAttendanceBulk requires a single tenant');
    }
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const values: unknown[] = [];
      const tuples = records.map((r, idx) => {
        const b = idx * 9;
        values.push(
          r.id,
          r.tenantId,
          r.staffId,
          r.date,
          r.status,
          r.notes,
          r.markedBy,
          r.createdAt,
          r.updatedAt,
        );
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4}::date,$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`;
      });
      const { rows } = await client.query(
        `INSERT INTO staff_hr_attendance (
           id, tenant_id, staff_id, attendance_date, status, notes, marked_by, created_at, updated_at
         ) VALUES ${tuples.join(',')}
         ON CONFLICT (tenant_id, staff_id, attendance_date)
         DO UPDATE SET status = EXCLUDED.status, notes = EXCLUDED.notes,
           -- PRC-M123: re-saving an unchanged status keeps the original recorder.
           marked_by = CASE WHEN staff_hr_attendance.status IS DISTINCT FROM EXCLUDED.status
                            THEN EXCLUDED.marked_by ELSE staff_hr_attendance.marked_by END,
           updated_at = now()
         RETURNING *`,
        values,
      );
      return (rows as Record<string, unknown>[]).map(mapAttendance);
    });
  }

  async upsertAttendance(record: StaffAttendanceRecord): Promise<StaffAttendanceRecord> {
    await ensureStaffHrSchema(this.pool);
    return this.run(record.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO staff_hr_attendance (
           id, tenant_id, staff_id, attendance_date, status, notes, marked_by, created_at, updated_at
         ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id, staff_id, attendance_date)
         DO UPDATE SET status = EXCLUDED.status, notes = EXCLUDED.notes,
           -- PRC-M123: re-saving an unchanged status keeps the original recorder.
           marked_by = CASE WHEN staff_hr_attendance.status IS DISTINCT FROM EXCLUDED.status
                            THEN EXCLUDED.marked_by ELSE staff_hr_attendance.marked_by END,
           updated_at = now()
         RETURNING *`,
        [
          record.id,
          record.tenantId,
          record.staffId,
          record.date,
          record.status,
          record.notes,
          record.markedBy,
          record.createdAt,
          record.updatedAt,
        ],
      );
      return mapAttendance(rows[0] as Record<string, unknown>);
    });
  }

  async listAttendance(
    tenantId: string,
    filter: AttendanceListFilter,
  ): Promise<StaffAttendanceRecord[]> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = attendanceFilter(tenantId, filter);
      const { rows } = await client.query(
        `SELECT * FROM staff_hr_attendance WHERE ${where} ORDER BY attendance_date, staff_id`,
        values,
      );
      return rows.map((row) => mapAttendance(row as Record<string, unknown>));
    });
  }

  async listAttendancePage(
    tenantId: string,
    filter: AttendanceListFilter,
    window: PageWindow,
  ): Promise<PagedRows<StaffAttendanceRecord>> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, async (client) => {
      const { where, values } = attendanceFilter(tenantId, filter);
      return pagedSelect(
        client,
        'staff_hr_attendance',
        where,
        'attendance_date, staff_id',
        values,
        window,
        mapAttendance,
      );
    });
  }

  async findAttendance(
    tenantId: string,
    staffId: string,
    date: string,
  ): Promise<StaffAttendanceRecord | null> {
    const rows = await this.listAttendance(tenantId, { staffId, date });
    return rows[0] ?? null;
  }
  async findPayrollExport(
    tenantId: string,
    month: string,
  ): Promise<StaffPayrollExportRecord | null> {
    await ensureStaffHrSchema(this.pool);
    return this.run(tenantId, (client) => selectCurrentPayrollExport(client, tenantId, month));
  }

  async savePayrollExport(record: StaffPayrollExportRecord): Promise<StaffPayrollExportRecord> {
    await ensureStaffHrSchema(this.pool);
    return this.run(record.tenantId, async (client) => {
      const existing = await selectCurrentPayrollExport(client, record.tenantId, record.month);
      if (existing) throw new PayrollRunAlreadyPostedError(record.month);
      await insertPostedRunOnce(
        record.month,
        client.query(
          `INSERT INTO staff_payroll_runs (
           id, tenant_id, month, status, gross_cents, deductions_cents, net_cents,
           csv_artifact, trial_balance_json, lines_json, posted_at, created_at,
           reverses_run_id, replaces_run_id
         ) VALUES (
           $1,$2,$3,'posted',$4,$5,$6,$7,$8::jsonb,$9::jsonb, now(), $10,
           NULL, $11
         )`,
          [
            record.runId,
            record.tenantId,
            record.month,
            record.grossCents,
            record.deductionsCents,
            record.netCents,
            record.csv,
            record.trialBalanceJson,
            record.rowsJson,
            record.createdAt,
            record.replacesRunId ?? null,
          ],
        ),
      );
      await insertPayrollLines(client, record);
      return {
        ...record,
        status: 'posted',
        reversesRunId: null,
        replacesRunId: record.replacesRunId ?? null,
      };
    });
  }

  async reverseAndReplacePayrollExport(
    replacement: StaffPayrollExportRecord,
  ): Promise<StaffPayrollExportRecord> {
    await ensureStaffHrSchema(this.pool);
    return this.run(replacement.tenantId, async (client) => {
      const current = await selectCurrentPayrollExport(
        client,
        replacement.tenantId,
        replacement.month,
      );
      if (!current) {
        await insertPostedRunOnce(
          replacement.month,
          client.query(
            `INSERT INTO staff_payroll_runs (
             id, tenant_id, month, status, gross_cents, deductions_cents, net_cents,
             csv_artifact, trial_balance_json, lines_json, posted_at, created_at,
             reverses_run_id, replaces_run_id
           ) VALUES (
             $1,$2,$3,'posted',$4,$5,$6,$7,$8::jsonb,$9::jsonb, now(), $10,
             NULL, NULL
           )`,
            [
              replacement.runId,
              replacement.tenantId,
              replacement.month,
              replacement.grossCents,
              replacement.deductionsCents,
              replacement.netCents,
              replacement.csv,
              replacement.trialBalanceJson,
              replacement.rowsJson,
              replacement.createdAt,
            ],
          ),
        );
        await insertPayrollLines(client, replacement);
        return {
          ...replacement,
          status: 'posted',
          reversesRunId: null,
          replacesRunId: null,
        };
      }

      const reversalId = randomUUID();
      await insertReplaceChainRow(
        current.month,
        client.query(
          `INSERT INTO staff_payroll_runs (
           id, tenant_id, month, status, gross_cents, deductions_cents, net_cents,
           csv_artifact, trial_balance_json, lines_json, posted_at, created_at,
           reverses_run_id, replaces_run_id
         ) VALUES (
           $1,$2,$3,'reversal',$4,$5,$6,$7,$8::jsonb,$9::jsonb, now(), now(),
           $10, NULL
         )`,
          [
            reversalId,
            current.tenantId,
            current.month,
            current.grossCents,
            current.deductionsCents,
            current.netCents,
            current.csv,
            current.trialBalanceJson,
            current.rowsJson,
            current.runId,
          ],
        ),
      );

      await insertReplaceChainRow(
        replacement.month,
        client.query(
          `INSERT INTO staff_payroll_runs (
           id, tenant_id, month, status, gross_cents, deductions_cents, net_cents,
           csv_artifact, trial_balance_json, lines_json, posted_at, created_at,
           reverses_run_id, replaces_run_id
         ) VALUES (
           $1,$2,$3,'posted',$4,$5,$6,$7,$8::jsonb,$9::jsonb, now(), $10,
           NULL, $11
         )`,
          [
            replacement.runId,
            replacement.tenantId,
            replacement.month,
            replacement.grossCents,
            replacement.deductionsCents,
            replacement.netCents,
            replacement.csv,
            replacement.trialBalanceJson,
            replacement.rowsJson,
            replacement.createdAt,
            current.runId,
          ],
        ),
      );
      await insertPayrollLines(client, replacement);
      return {
        ...replacement,
        status: 'posted',
        reversesRunId: null,
        replacesRunId: current.runId,
      };
    });
  }
}
