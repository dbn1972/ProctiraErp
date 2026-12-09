/**
 * Postgres-backed staff leave repository (raw `pg` — no Prisma).
 */
import {
  assertInMemoryFallbackAllowed,
  assertPostgresRepositoryAvailable,
  createDatabaseSchemaReadinessCheck,
  getSharedPgPool,
  withPgTenant,
  type PgQueryable,
} from '@proctira/database';
import type pg from 'pg';

import type { PagedRows, PageWindow } from './hr-store.js';
import { InMemoryStaffLeaveRepository } from './in-memory-leave-repository.js';
import {
  InsufficientLeaveBalanceError,
  LeaveBalanceMissingError,
  LeaveNotCancellableError,
  LeaveNotPendingError,
  LeaveOverlapError,
  type CancelLeaveAtomicInput,
  type CancelLeaveResult,
  type DecideLeaveAtomicInput,
  type LeaveListFilter,
  type StaffLeaveBalanceEntity,
  type StaffLeaveEntity,
  type StaffLeaveRepository,
  type StaffLeaveStatus,
  type StaffLeaveType,
} from './leave-repository.js';

export type PgPoolLike = Pick<pg.Pool, 'query' | 'end'> & Partial<Pick<pg.Pool, 'connect'>>;

/** PRC-M373: EXCLUDE constraint from db/sql/311 (one live leave per staff per day). */
const LEAVE_OVERLAP_CONSTRAINT = 'staff_leave_requests_no_overlap_excl';

const ensureStaffLeaveSchemaReady = createDatabaseSchemaReadinessCheck('staff leave', 'staffLeave');

export function isPgStaffLeaveEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getSharedStaffLeavePool(): pg.Pool | null {
  return getSharedPgPool();
}

export async function ensureStaffLeaveSchema(
  pool: PgPoolLike = getSharedStaffLeavePool()!,
): Promise<void> {
  if (!pool) throw new Error('DATABASE_URL is required for staff leave schema ensure');
  await ensureStaffLeaveSchemaReady(pool);
}

function toDateStr(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function mapLeave(row: Record<string, unknown>): StaffLeaveEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    leaveType: String(row.leave_type) as StaffLeaveType,
    startDate: toDateStr(row.start_date),
    endDate: toDateStr(row.end_date),
    reason: row.reason == null ? null : String(row.reason),
    status: String(row.status) as StaffLeaveStatus,
    decidedBy: row.decided_by == null ? null : String(row.decided_by),
    decidedAt: row.decided_at == null ? null : new Date(String(row.decided_at)),
    decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at)),
  };
}

function mapBalance(row: Record<string, unknown>): StaffLeaveBalanceEntity {
  return {
    tenantId: String(row.tenant_id),
    staffId: String(row.staff_id),
    leaveType: String(row.leave_type) as StaffLeaveType,
    balanceDays: Number(row.balance_days),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at)),
  };
}

export class PgStaffLeaveRepository implements StaffLeaveRepository {
  constructor(private readonly pool: PgPoolLike) {}

  async ensureSchema(): Promise<void> {
    await ensureStaffLeaveSchema(this.pool);
  }

  /** Bind app.tenant_id for RLS (G-103) before leave queries. */
  private withTenant<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    return withPgTenant(this.pool, tenantId, fn);
  }

  async createLeave(
    data: Omit<StaffLeaveEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<StaffLeaveEntity> {
    await this.ensureSchema();
    try {
      return await this.withTenant(data.tenantId, async (client) => {
        const result = await client.query(
          `INSERT INTO staff_leave_requests (
             id, tenant_id, staff_id, leave_type, start_date, end_date, reason, status, decided_by, decided_at
           ) VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,$8,$9,$10) RETURNING *`,
          [
            data.id,
            data.tenantId,
            data.staffId,
            data.leaveType,
            data.startDate,
            data.endDate,
            data.reason,
            data.status,
            data.decidedBy,
            data.decidedAt,
          ],
        );
        return mapLeave(result.rows[0] as Record<string, unknown>);
      });
    } catch (error) {
      const pgErr = error as { code?: string; constraint?: string };
      if (pgErr.code === '23P01' && pgErr.constraint === LEAVE_OVERLAP_CONSTRAINT) {
        throw new LeaveOverlapError(data.staffId, data.startDate, data.endDate);
      }
      throw error;
    }
  }

  async listLeavesPage(
    tenantId: string,
    window: PageWindow,
    filter: LeaveListFilter = {},
  ): Promise<PagedRows<StaffLeaveEntity>> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      // AIT-T04-006: school scope resolves staff -> institution through staff_assignments.
      const school = filter.institutionId ?? null;
      const where = `tenant_id = $1 AND ($2::uuid IS NULL OR EXISTS (
          SELECT 1 FROM staff_assignments a
           WHERE a.tenant_id = staff_leave_requests.tenant_id
             AND a.staff_id = staff_leave_requests.staff_id
             AND a.institution_id = $2::uuid))`;
      const count = await client.query(
        `SELECT COUNT(*)::int AS total FROM staff_leave_requests WHERE ${where}`,
        [tenantId, school],
      );
      const result = await client.query(
        `SELECT * FROM staff_leave_requests WHERE ${where}
          ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
        [tenantId, school, window.limit, window.offset],
      );
      return {
        rows: result.rows.map((row) => mapLeave(row as Record<string, unknown>)),
        total: Number((count.rows[0] as { total?: unknown } | undefined)?.total ?? 0),
      };
    });
  }

  async listLeaves(tenantId: string): Promise<StaffLeaveEntity[]> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `SELECT * FROM staff_leave_requests WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [tenantId],
      );
      return result.rows.map((row) => mapLeave(row as Record<string, unknown>));
    });
  }

  async findLeaveById(id: string, tenantId: string): Promise<StaffLeaveEntity | null> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `SELECT * FROM staff_leave_requests WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [id, tenantId],
      );
      if (!result.rows[0]) return null;
      return mapLeave(result.rows[0] as Record<string, unknown>);
    });
  }

  async updateLeave(
    id: string,
    tenantId: string,
    data: Partial<Pick<StaffLeaveEntity, 'status' | 'decidedBy' | 'decidedAt'>>,
  ): Promise<StaffLeaveEntity | null> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const existingResult = await client.query(
        `SELECT * FROM staff_leave_requests WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [id, tenantId],
      );
      if (!existingResult.rows[0]) return null;
      const existing = mapLeave(existingResult.rows[0] as Record<string, unknown>);
      const status = data.status ?? existing.status;
      const decidedBy = data.decidedBy !== undefined ? data.decidedBy : existing.decidedBy;
      const decidedAt = data.decidedAt !== undefined ? data.decidedAt : existing.decidedAt;
      const result = await client.query(
        `UPDATE staff_leave_requests
         SET status = $3, decided_by = $4, decided_at = $5, updated_at = now()
         WHERE id = $1 AND tenant_id = $2
         RETURNING *`,
        [id, tenantId, status, decidedBy, decidedAt],
      );
      if (!result.rows[0]) return null;
      return mapLeave(result.rows[0] as Record<string, unknown>);
    });
  }

  async getBalance(
    tenantId: string,
    staffId: string,
    leaveType: StaffLeaveType,
  ): Promise<StaffLeaveBalanceEntity | null> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `SELECT * FROM staff_leave_balances
         WHERE tenant_id = $1 AND staff_id = $2 AND leave_type = $3
         LIMIT 1`,
        [tenantId, staffId, leaveType],
      );
      if (!result.rows[0]) return null;
      return mapBalance(result.rows[0] as Record<string, unknown>);
    });
  }

  async setBalance(
    tenantId: string,
    staffId: string,
    leaveType: StaffLeaveType,
    balanceDays: number,
  ): Promise<StaffLeaveBalanceEntity> {
    if (balanceDays < 0) {
      throw new Error('balanceDays must be >= 0');
    }
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `INSERT INTO staff_leave_balances (tenant_id, staff_id, leave_type, balance_days, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, staff_id, leave_type) DO UPDATE SET
           balance_days = EXCLUDED.balance_days,
           updated_at = now()
         RETURNING *`,
        [tenantId, staffId, leaveType, balanceDays],
      );
      return mapBalance(result.rows[0] as Record<string, unknown>);
    });
  }

  async setBalancesAtomic(
    tenantId: string,
    rows: readonly { staffId: string; leaveType: StaffLeaveType; balanceDays: number }[],
  ): Promise<StaffLeaveBalanceEntity[]> {
    if (rows.some((r) => r.balanceDays < 0)) {
      throw new Error('balanceDays must be >= 0');
    }
    await this.ensureSchema();
    // withPgTenant wraps fn in BEGIN/COMMIT, so any failing row rolls back the batch.
    return this.withTenant(tenantId, async (client) => {
      const out: StaffLeaveBalanceEntity[] = [];
      for (const row of rows) {
        const result = await client.query(
          `INSERT INTO staff_leave_balances (tenant_id, staff_id, leave_type, balance_days, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (tenant_id, staff_id, leave_type) DO UPDATE SET
             balance_days = EXCLUDED.balance_days,
             updated_at = now()
           RETURNING *`,
          [tenantId, row.staffId, row.leaveType, row.balanceDays],
        );
        out.push(mapBalance(result.rows[0] as Record<string, unknown>));
      }
      return out;
    });
  }

  async adjustBalance(
    tenantId: string,
    staffId: string,
    leaveType: StaffLeaveType,
    deltaDays: number,
  ): Promise<StaffLeaveBalanceEntity> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      // G-718: lock the balance row for the rest of this transaction so two
      // concurrent approvals serialize instead of both reading the same balance.
      const existing = await client.query(
        `SELECT * FROM staff_leave_balances
         WHERE tenant_id = $1 AND staff_id = $2 AND leave_type = $3
         LIMIT 1
         FOR UPDATE`,
        [tenantId, staffId, leaveType],
      );
      const current = existing.rows[0]
        ? Number((existing.rows[0] as { balance_days: unknown }).balance_days)
        : 0;
      const next = current + deltaDays;
      if (next < 0) {
        throw new InsufficientLeaveBalanceError(leaveType, -deltaDays, current);
      }
      const result = await client.query(
        `INSERT INTO staff_leave_balances (tenant_id, staff_id, leave_type, balance_days, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, staff_id, leave_type) DO UPDATE SET
           balance_days = EXCLUDED.balance_days,
           updated_at = now()
         RETURNING *`,
        [tenantId, staffId, leaveType, next],
      );
      return mapBalance(result.rows[0] as Record<string, unknown>);
    });
  }
  async decideLeaveAtomically(
    tenantId: string,
    leaveId: string,
    input: DecideLeaveAtomicInput,
  ): Promise<StaffLeaveEntity | null> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const locked = await client.query(
        `SELECT * FROM staff_leave_requests WHERE id = $1 AND tenant_id = $2 LIMIT 1 FOR UPDATE`,
        [leaveId, tenantId],
      );
      if (!locked.rows[0]) return null;
      const leave = mapLeave(locked.rows[0] as Record<string, unknown>);
      if (leave.status !== 'pending') throw new LeaveNotPendingError(leave.status);
      if (input.debitDays !== null && input.debitDays > 0) {
        const bal = await client.query(
          `SELECT balance_days FROM staff_leave_balances
           WHERE tenant_id = $1 AND staff_id = $2 AND leave_type = $3
           LIMIT 1
           FOR UPDATE`,
          [tenantId, leave.staffId, leave.leaveType],
        );
        if (!bal.rows[0]) throw new LeaveBalanceMissingError(leave.staffId, leave.leaveType);
        const current = Number((bal.rows[0] as { balance_days: unknown }).balance_days);
        const next = current - input.debitDays;
        if (next < 0) {
          throw new InsufficientLeaveBalanceError(leave.leaveType, input.debitDays, current);
        }
        await client.query(
          `UPDATE staff_leave_balances SET balance_days = $4, updated_at = now()
           WHERE tenant_id = $1 AND staff_id = $2 AND leave_type = $3`,
          [tenantId, leave.staffId, leave.leaveType, next],
        );
      }
      const result = await client.query(
        `UPDATE staff_leave_requests
         SET status = $3, decided_by = $4, decided_at = $5, decision_reason = $6,
             updated_at = now()
         WHERE id = $1 AND tenant_id = $2 AND status = 'pending'
         RETURNING *`,
        [leaveId, tenantId, input.status, input.decidedBy, input.decidedAt, input.decisionReason],
      );
      if (!result.rows[0]) throw new LeaveNotPendingError(leave.status);
      return mapLeave(result.rows[0] as Record<string, unknown>);
    });
  }

  async cancelLeaveAtomically(
    tenantId: string,
    leaveId: string,
    input: CancelLeaveAtomicInput,
  ): Promise<CancelLeaveResult | null> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const locked = await client.query(
        `SELECT * FROM staff_leave_requests WHERE id = $1 AND tenant_id = $2 LIMIT 1 FOR UPDATE`,
        [leaveId, tenantId],
      );
      if (!locked.rows[0]) return null;
      const leave = mapLeave(locked.rows[0] as Record<string, unknown>);
      if (leave.status !== 'pending' && leave.status !== 'approved') {
        throw new LeaveNotCancellableError(leave.status);
      }
      let creditedDays = 0;
      const credit = input.creditDaysIfApproved;
      if (leave.status === 'approved' && credit !== null && credit > 0) {
        // Restore exactly what the approval debited; the balance row existed then
        // (approval requires it), so an upsert only matters if it was removed since.
        await client.query(
          `INSERT INTO staff_leave_balances (tenant_id, staff_id, leave_type, balance_days, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (tenant_id, staff_id, leave_type) DO UPDATE SET
             balance_days = staff_leave_balances.balance_days + EXCLUDED.balance_days,
             updated_at = now()`,
          [tenantId, leave.staffId, leave.leaveType, credit],
        );
        creditedDays = credit;
      }
      const result = await client.query(
        `UPDATE staff_leave_requests
            SET status = 'cancelled', cancelled_by = $3, cancelled_at = $4, updated_at = now()
          WHERE id = $1 AND tenant_id = $2 AND status = $5
          RETURNING *`,
        [leaveId, tenantId, input.cancelledBy, input.cancelledAt, leave.status],
      );
      if (!result.rows[0]) throw new LeaveNotCancellableError(leave.status);
      return {
        leave: mapLeave(result.rows[0] as Record<string, unknown>),
        previousStatus: leave.status,
        creditedDays,
      };
    });
  }

  async isStaffLinkedToPrincipal(
    tenantId: string,
    staffId: string,
    principalId: string,
  ): Promise<boolean> {
    await this.ensureSchema();
    return this.withTenant(tenantId, async (client) => {
      const result = await client.query(
        `SELECT 1 FROM staff
          WHERE tenant_id = $1 AND id = $2 AND user_id IS NOT NULL AND user_id::text = $3
          LIMIT 1`,
        [tenantId, staffId, principalId],
      );
      return result.rows.length > 0;
    });
  }
}

export function createStaffLeaveRepository(): StaffLeaveRepository {
  const url = process.env.DATABASE_URL?.trim();
  if (url) {
    const pool = getSharedStaffLeavePool();
    assertPostgresRepositoryAvailable('staff-leave', pool);
    return new PgStaffLeaveRepository(pool);
  }
  assertInMemoryFallbackAllowed('staff-leave');
  return new InMemoryStaffLeaveRepository();
}
