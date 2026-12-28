/**
 * Prisma Staff Assignment Repository
 *
 * Production implementation of {@link StaffAssignmentRepository} backed by
 * PostgreSQL via Prisma (table `staff_assignments`), RLS-safe through
 * {@link withTenantTransaction} (tenantId also kept in every `where` clause
 * as defense-in-depth).
 *
 * Date handling: the entity uses ISO date strings (YYYY-MM-DD) while the DB
 * columns are `@db.Date` → converted both ways at the boundary.
 *
 * findOverlapping: candidate rows are fetched by the five equality keys plus
 * status=ACTIVE, then the exact datesOverlap() rule from the in-memory
 * implementation is applied in TypeScript for exact behavioral parity.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { withTenantTransaction } from '@proctira/database';
import type { PrismaClient } from '@proctira/database';

import {
  assertAllocationFits,
  type AllocationGuard,
  type StaffAssignmentEntity,
  type StaffAssignmentFilter,
  type StaffAssignmentRepository,
} from './assignment-repository.js';
import { endedFields } from './in-memory-assignment-repository.js';

type AssignmentTx = Parameters<Parameters<typeof withTenantTransaction>[2]>[0];

/**
 * PRC-M375: serialize allocation checks per staff member by locking the staff
 * row, then evaluate the cap against that staff's assignments in the same tx.
 */
async function lockStaffAndAssertAllocation(
  tx: AssignmentTx,
  tenantId: string,
  staffId: string,
  candidate: Parameters<typeof assertAllocationFits>[1],
  guard: AllocationGuard,
): Promise<void> {
  await tx.$queryRawUnsafe(
    'SELECT id FROM staff WHERE id = $1::uuid AND tenant_id = $2::uuid FOR UPDATE',
    staffId,
    tenantId,
  );
  const rows = (await tx.staffAssignment.findMany({
    where: { tenantId, staffId, status: 'ACTIVE' },
  })) as StaffAssignmentRow[];
  assertAllocationFits(rows.map(toEntity), candidate, guard);
}

interface StaffAssignmentRow {
  id: string;
  tenantId: string;
  staffId: string;
  institutionId: string;
  /** Nullable in the DB since db/sql/098 (administrative assignments). */
  subjectId: string | null;
  classId: string | null;
  role: string;
  allocationPercentage: number;
  startDate: Date;
  endDate: Date | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toEntity(row: StaffAssignmentRow): StaffAssignmentEntity {
  return {
    id: row.id,
    tenantId: row.tenantId,
    staffId: row.staffId,
    institutionId: row.institutionId,
    subjectId: row.subjectId,
    classId: row.classId,
    role: row.role,
    allocationPercentage: row.allocationPercentage,
    startDate: toIsoDate(row.startDate),
    endDate: row.endDate ? toIsoDate(row.endDate) : null,
    status: row.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Check if two date ranges overlap (exact rule from the in-memory repo).
 * A null end date means the range extends indefinitely.
 */
function datesOverlap(
  start1: string,
  end1: string | null,
  start2: string,
  end2: string | null,
): boolean {
  const start1BeforeEnd2 = end2 === null || start1 < end2;
  const start2BeforeEnd1 = end1 === null || start2 < end1;
  return start1BeforeEnd2 && start2BeforeEnd1;
}

export class PrismaAssignmentRepository implements StaffAssignmentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    data: Omit<StaffAssignmentEntity, 'createdAt' | 'updatedAt'>,
    guard?: AllocationGuard,
  ): Promise<StaffAssignmentEntity> {
    return withTenantTransaction(this.prisma, data.tenantId, async (tx) => {
      if (guard) {
        await lockStaffAndAssertAllocation(tx, data.tenantId, data.staffId, data, guard);
      }
      const row = (await tx.staffAssignment.create({
        data: {
          id: data.id,
          tenantId: data.tenantId,
          staffId: data.staffId,
          institutionId: data.institutionId,
          subjectId: data.subjectId,
          classId: data.classId,
          role: data.role,
          allocationPercentage: data.allocationPercentage,
          startDate: new Date(data.startDate),
          endDate: data.endDate ? new Date(data.endDate) : null,
          status: data.status,
        },
      })) as StaffAssignmentRow;
      return toEntity(row);
    });
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<StaffAssignmentEntity>,
    guard?: AllocationGuard,
  ): Promise<StaffAssignmentEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const existing = (await tx.staffAssignment.findFirst({
        where: { id, tenantId },
      })) as StaffAssignmentRow | null;
      if (!existing) return null;

      const current = toEntity(existing);
      const merged: StaffAssignmentEntity = { ...current };
      const mergedRecord = merged as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        if (
          key === 'id' ||
          key === 'tenantId' ||
          key === 'staffId' ||
          key === 'institutionId' ||
          key === 'subjectId' ||
          key === 'classId' ||
          key === 'createdAt' ||
          key === 'updatedAt'
        ) {
          continue;
        }
        mergedRecord[key] = value;
      }
      if (guard) {
        await lockStaffAndAssertAllocation(tx, tenantId, current.staffId, merged, guard);
      }

      const row = (await tx.staffAssignment.update({
        where: { id },
        data: {
          role: merged.role,
          allocationPercentage: merged.allocationPercentage,
          startDate: new Date(merged.startDate),
          endDate: merged.endDate ? new Date(merged.endDate) : null,
          status: merged.status,
        },
      })) as StaffAssignmentRow;
      return toEntity(row);
    });
  }

  async findById(id: string, tenantId: string): Promise<StaffAssignmentEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.staffAssignment.findFirst({
        where: { id, tenantId },
      })) as StaffAssignmentRow | null;
      return row ? toEntity(row) : null;
    });
  }

  async findActiveByStaffId(staffId: string, tenantId: string): Promise<StaffAssignmentEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = (await tx.staffAssignment.findMany({
        where: { tenantId, staffId, status: 'ACTIVE' },
      })) as StaffAssignmentRow[];
      return rows.map(toEntity);
    });
  }

  async hasActiveAssignmentAt(
    staffId: string,
    tenantId: string,
    institutionId: string,
  ): Promise<boolean> {
    // count() reads no columns, so NULL subject_id/class_id rows (admin
    // assignments, db/sql/098) cannot trip Prisma's non-nullable decoding.
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const count = await tx.staffAssignment.count({
        where: { tenantId, staffId, institutionId, status: 'ACTIVE' },
      });
      return count > 0;
    });
  }

  /** PRC-L323: ACTIVE assignments at the institution not ended before today (UTC). */
  async countActiveAtInstitution(tenantId: string, institutionId: string): Promise<number> {
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    return withTenantTransaction(this.prisma, tenantId, async (tx) =>
      tx.staffAssignment.count({
        where: {
          tenantId,
          institutionId,
          status: 'ACTIVE',
          OR: [{ endDate: null }, { endDate: { gte: today } }],
        },
      }),
    );
  }

  /**
   * PRC-M172 (Charter §32 relocation): resolve `principalIds` -> `staff.user_id` -> active
   * `staff_assignments` rows for `classId`, as two sequential Prisma-model queries (never
   * `$queryRaw`/`$queryRawUnsafe`) — this package owns both `staff` and `staff_assignments`,
   * so there is no cross-service join here, only a cross-table one within this service.
   */
  async listActiveStaffIdsForClass(
    tenantId: string,
    classId: string,
    principalIds: readonly string[],
  ): Promise<string[]> {
    const ids = [...new Set(principalIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (ids.length === 0) return [];
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const staffRows = await tx.staff.findMany({
        where: { tenantId, userId: { in: ids }, deletedAt: null },
        select: { id: true },
      });
      const staffIds = staffRows.map((row) => row.id);
      if (staffIds.length === 0) return [];
      const assignmentRows = await tx.staffAssignment.findMany({
        where: {
          tenantId,
          classId,
          status: 'ACTIVE',
          staffId: { in: staffIds },
          OR: [{ endDate: null }, { endDate: { gte: new Date() } }],
        },
        select: { staffId: true },
      });
      return [...new Set(assignmentRows.map((row) => row.staffId))];
    });
  }

  async findOverlapping(
    tenantId: string,
    staffId: string,
    institutionId: string,
    subjectId: string | null,
    classId: string | null,
    startDate: string,
    endDate: string | null,
    excludeId?: string,
  ): Promise<StaffAssignmentEntity[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = (await tx.staffAssignment.findMany({
        where: {
          tenantId,
          staffId,
          institutionId,
          subjectId,
          classId,
          status: 'ACTIVE',
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
      })) as StaffAssignmentRow[];

      return rows
        .map(toEntity)
        .filter((entity) => datesOverlap(entity.startDate, entity.endDate, startDate, endDate));
    });
  }

  async list(
    tenantId: string,
    filter: StaffAssignmentFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StaffAssignmentEntity>> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where: Record<string, unknown> = { tenantId };
      if (filter.staffId) where['staffId'] = filter.staffId;
      if (filter.institutionId) where['institutionId'] = filter.institutionId;
      if (filter.subjectId) where['subjectId'] = filter.subjectId;
      if (filter.classId) where['classId'] = filter.classId;
      if (filter.status) where['status'] = filter.status;

      const page = pagination.page;
      const pageSize = pagination.pageSize;

      const [totalItems, rows] = await Promise.all([
        tx.staffAssignment.count({ where }),
        tx.staffAssignment.findMany({
          where,
          orderBy: { startDate: 'desc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }) as Promise<StaffAssignmentRow[]>,
      ]);

      return {
        data: rows.map(toEntity),
        meta: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    });
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      // PRC-M375: end-date instead of hard delete so assignment history is kept.
      const existing = (await tx.staffAssignment.findFirst({
        where: { id, tenantId },
      })) as StaffAssignmentRow | null;
      if (!existing) return false;
      const ended = endedFields(toEntity(existing));
      const result = await tx.staffAssignment.updateMany({
        where: { id, tenantId },
        data: { status: ended.status, endDate: ended.endDate ? new Date(ended.endDate) : null },
      });
      return result.count > 0;
    });
  }
}
