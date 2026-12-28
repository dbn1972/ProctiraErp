/**
 * In-Memory Staff Assignment Repository
 *
 * Used for unit testing without database dependencies.
 * Implements the StaffAssignmentRepository interface with a simple Map-based store.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import {
  assertAllocationFits,
  type AllocationGuard,
  type StaffAssignmentEntity,
  type StaffAssignmentFilter,
  type StaffAssignmentRepository,
} from './assignment-repository.js';

function stripUndefined<T extends object>(data: T): Partial<T> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** PRC-M375: soft end — INACTIVE and end-dated today when already started. */
export function endedFields(
  entity: Pick<StaffAssignmentEntity, 'startDate' | 'endDate'>,
  today: string = new Date().toISOString().slice(0, 10),
): Pick<StaffAssignmentEntity, 'status' | 'endDate'> {
  const endDate =
    entity.startDate < today && (entity.endDate === null || entity.endDate > today)
      ? today
      : entity.endDate;
  return { status: 'INACTIVE', endDate };
}

export class InMemoryAssignmentRepository implements StaffAssignmentRepository {
  private assignments: Map<string, StaffAssignmentEntity> = new Map();
  /** PRC-M172: staffId -> principalId, additive test-only link (staff has no `userId` field). */
  private readonly principalLinks = new Map<string, string>();

  /** Test helper: link a staff id to the principal (`staff.user_id`) that maps to it. */
  linkPrincipalToStaff(principalId: string, staffId: string): void {
    this.principalLinks.set(staffId, principalId);
  }

  private forStaff(tenantId: string, staffId: string): StaffAssignmentEntity[] {
    return [...this.assignments.values()].filter(
      (a) => a.tenantId === tenantId && a.staffId === staffId,
    );
  }
  async create(
    data: Omit<StaffAssignmentEntity, 'createdAt' | 'updatedAt'>,
    guard?: AllocationGuard,
  ): Promise<StaffAssignmentEntity> {
    // No await between check and write: atomic on the single JS thread.
    if (guard) assertAllocationFits(this.forStaff(data.tenantId, data.staffId), data, guard);
    const now = new Date();
    const entity: StaffAssignmentEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.assignments.set(entity.id, entity);
    return entity;
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<StaffAssignmentEntity>,
    guard?: AllocationGuard,
  ): Promise<StaffAssignmentEntity | null> {
    const existing = this.assignments.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    if (guard) {
      assertAllocationFits(
        this.forStaff(tenantId, existing.staffId),
        { ...existing, ...stripUndefined(data), id },
        guard,
      );
    }

    const updated: StaffAssignmentEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      staffId: existing.staffId,
      institutionId: existing.institutionId,
      subjectId: existing.subjectId,
      classId: existing.classId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.assignments.set(id, updated);
    return updated;
  }

  async findById(id: string, tenantId: string): Promise<StaffAssignmentEntity | null> {
    const entity = this.assignments.get(id);
    if (!entity || entity.tenantId !== tenantId) {
      return null;
    }
    return entity;
  }

  async findActiveByStaffId(staffId: string, tenantId: string): Promise<StaffAssignmentEntity[]> {
    return Array.from(this.assignments.values()).filter(
      (entity) =>
        entity.tenantId === tenantId && entity.staffId === staffId && entity.status === 'ACTIVE',
    );
  }

  async hasActiveAssignmentAt(
    staffId: string,
    tenantId: string,
    institutionId: string,
  ): Promise<boolean> {
    const active = await this.findActiveByStaffId(staffId, tenantId);
    return active.some((entity) => entity.institutionId === institutionId);
  }

  /** PRC-L323: ACTIVE assignments at the institution not ended before today. */
  async countActiveAtInstitution(tenantId: string, institutionId: string): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    return [...this.assignments.values()].filter(
      (a) =>
        a.tenantId === tenantId &&
        a.institutionId === institutionId &&
        a.status === 'ACTIVE' &&
        (a.endDate === null || a.endDate >= today),
    ).length;
  }

  /** PRC-M172: staff ids linked to any of `principalIds` with an active assignment to `classId`. */
  async listActiveStaffIdsForClass(
    tenantId: string,
    classId: string,
    principalIds: readonly string[],
  ): Promise<string[]> {
    const wanted = new Set(principalIds.filter(Boolean));
    const today = new Date().toISOString().slice(0, 10);
    return [
      ...new Set(
        [...this.assignments.values()]
          .filter(
            (a) =>
              a.tenantId === tenantId &&
              a.classId === classId &&
              a.status === 'ACTIVE' &&
              (a.endDate === null || a.endDate >= today) &&
              wanted.has(this.principalLinks.get(a.staffId) ?? ''),
          )
          .map((a) => a.staffId),
      ),
    ];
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
    return Array.from(this.assignments.values()).filter((entity) => {
      // Must be same tenant, staff, institution, subject, class
      if (entity.tenantId !== tenantId) return false;
      if (entity.staffId !== staffId) return false;
      if (entity.institutionId !== institutionId) return false;
      if (entity.subjectId !== subjectId) return false;
      if (entity.classId !== classId) return false;
      if (entity.status !== 'ACTIVE') return false;
      if (excludeId && entity.id === excludeId) return false;

      // Check date overlap using the rule:
      // Two ranges [s1, e1] and [s2, e2] overlap if s1 < e2 AND s2 < e1
      // When end is null, treat as +infinity
      return this.datesOverlap(entity.startDate, entity.endDate, startDate, endDate);
    });
  }

  /**
   * Check if two date ranges overlap.
   * A null end date means the range extends indefinitely.
   */
  private datesOverlap(
    start1: string,
    end1: string | null,
    start2: string,
    end2: string | null,
  ): boolean {
    // Range 1 starts before range 2 ends (or range 2 has no end)
    const start1BeforeEnd2 = end2 === null || start1 < end2;
    // Range 2 starts before range 1 ends (or range 1 has no end)
    const start2BeforeEnd1 = end1 === null || start2 < end1;

    return start1BeforeEnd2 && start2BeforeEnd1;
  }

  async list(
    tenantId: string,
    filter: StaffAssignmentFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StaffAssignmentEntity>> {
    let items = Array.from(this.assignments.values()).filter(
      (entity) => entity.tenantId === tenantId,
    );

    // Apply filters
    if (filter.staffId) {
      items = items.filter((entity) => entity.staffId === filter.staffId);
    }
    if (filter.institutionId) {
      items = items.filter((entity) => entity.institutionId === filter.institutionId);
    }
    if (filter.subjectId) {
      items = items.filter((entity) => entity.subjectId === filter.subjectId);
    }
    if (filter.classId) {
      items = items.filter((entity) => entity.classId === filter.classId);
    }
    if (filter.status) {
      items = items.filter((entity) => entity.status === filter.status);
    }

    // Sort by startDate descending (most recent first)
    items.sort((a, b) => b.startDate.localeCompare(a.startDate));

    // Paginate
    const totalItems = items.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize);
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = items.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
        totalPages,
      },
    };
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    const entity = this.assignments.get(id);
    if (!entity || entity.tenantId !== tenantId) {
      return false;
    }
    this.assignments.set(id, { ...entity, ...endedFields(entity), updatedAt: new Date() });
    return true;
  }

  // Test helper
  clear(): void {
    this.assignments.clear();
  }
}
