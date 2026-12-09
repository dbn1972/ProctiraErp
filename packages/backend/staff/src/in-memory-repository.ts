/**
 * In-Memory Staff Repository
 *
 * Used for unit testing without database dependencies.
 * Implements the StaffRepository interface with a simple Map-based store.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import { writeOffboardMeta, type StaffOffboardMeta } from './offboard-meta.js';
import type {
  StaffEntity,
  StaffFilter,
  StaffOffboardRecord,
  StaffRepository,
} from './staff-repository.js';
import { matchesStaffType } from './staff-type.js';

export class InMemoryStaffRepository implements StaffRepository {
  private staff: Map<string, StaffEntity> = new Map();
  /**
   * PRC-L157: soft-deleted ids. Mirrors the Prisma adapter's `deletedAt`: the row
   * is retained, but reads, updates and lists no longer return it.
   */
  private readonly deletedIds = new Set<string>();
  /** PRC-M381: mirrors the staff offboard_* columns (db/sql/260). */
  private readonly offboardRecords = new Map<string, StaffOffboardRecord>();
  /**
   * PRC-H090: staff → institution index for school-scope parity with the Pg
   * repo. Keyed by `${tenantId}:${institutionId}` → set of staffIds.
   */
  private assignmentIndex: Map<string, Set<string>> = new Map();

  /** Test/seed helper: register that a staff member is assigned to an institution. */
  addAssignment(tenantId: string, institutionId: string, staffId: string): void {
    const key = `${tenantId}:${institutionId}`;
    const set = this.assignmentIndex.get(key) ?? new Set<string>();
    set.add(staffId);
    this.assignmentIndex.set(key, set);
  }

  private staffIdsForInstitution(tenantId: string, institutionId: string): Set<string> {
    return this.assignmentIndex.get(`${tenantId}:${institutionId}`) ?? new Set<string>();
  }

  /** PRC-H090: institution ids a staff member is assigned to. */
  async findInstitutionIds(tenantId: string, staffId: string): Promise<string[]> {
    const out: string[] = [];
    for (const [key, ids] of this.assignmentIndex) {
      const [t, institutionId] = key.split(':');
      if (t === tenantId && institutionId && ids.has(staffId)) out.push(institutionId);
    }
    return out;
  }

  async create(data: Omit<StaffEntity, 'createdAt' | 'updatedAt'>): Promise<StaffEntity> {
    const now = new Date();
    const entity: StaffEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.staff.set(entity.id, entity);
    return entity;
  }

  /** PRC-M381: check + write with no await in between (atomic on the event loop). */
  async markOffboarded(
    id: string,
    tenantId: string,
    meta: StaffOffboardMeta,
  ): Promise<StaffEntity | null> {
    const existing = this.staff.get(id);
    if (!existing || existing.tenantId !== tenantId || this.deletedIds.has(id)) return null;
    if (this.offboardRecords.has(id)) return null;
    this.offboardRecords.set(id, {
      effectiveDate: meta.effectiveDate,
      reason: meta.reason,
      decidedBy: meta.decidedBy,
      decidedAt: meta.decidedAt,
    });
    const updated: StaffEntity = {
      ...existing,
      status: 'INACTIVE',
      customData: writeOffboardMeta(existing.customData, meta),
      updatedAt: new Date(),
    };
    this.staff.set(id, updated);
    return updated;
  }

  async findOffboardRecord(id: string, tenantId: string): Promise<StaffOffboardRecord | null> {
    const existing = this.staff.get(id);
    if (!existing || existing.tenantId !== tenantId) return null;
    return this.offboardRecords.get(id) ?? null;
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<StaffEntity>,
  ): Promise<StaffEntity | null> {
    const existing = this.staff.get(id);
    if (!existing || existing.tenantId !== tenantId || this.deletedIds.has(id)) {
      return null;
    }

    const updated: StaffEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.staff.set(id, updated);
    return updated;
  }

  async findById(id: string, tenantId: string): Promise<StaffEntity | null> {
    const entity = this.staff.get(id);
    if (!entity || entity.tenantId !== tenantId || this.deletedIds.has(id)) {
      return null;
    }
    return entity;
  }

  async findByIdentityNumber(
    identityNumber: string,
    tenantId: string,
  ): Promise<StaffEntity | null> {
    for (const entity of this.staff.values()) {
      if (
        entity.tenantId === tenantId &&
        entity.identityNumber === identityNumber &&
        !this.deletedIds.has(entity.id)
      ) {
        return entity;
      }
    }
    return null;
  }

  async list(
    tenantId: string,
    filter: StaffFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StaffEntity>> {
    let items = Array.from(this.staff.values()).filter(
      (entity) => entity.tenantId === tenantId && !this.deletedIds.has(entity.id),
    );

    // Apply filters
    if (filter.status) {
      items = items.filter((entity) => entity.status === filter.status);
    }
    if (filter.position) {
      items = items.filter((entity) => entity.position === filter.position);
    }
    if (filter.staffType) {
      const type = filter.staffType;
      items = items.filter((entity) => matchesStaffType(entity.position, type));
    }
    if (filter.ids) {
      const ids = filter.ids;
      items = items.filter((entity) => ids.has(entity.id));
    }
    if (filter.institutionId) {
      // PRC-H090: restrict to staff assigned to the institution.
      const scoped = this.staffIdsForInstitution(tenantId, filter.institutionId);
      items = items.filter((entity) => scoped.has(entity.id));
    }
    if (filter.search) {
      const searchLower = filter.search.toLowerCase();
      items = items.filter(
        (entity) =>
          entity.firstName.toLowerCase().includes(searchLower) ||
          entity.lastName.toLowerCase().includes(searchLower) ||
          `${entity.firstName} ${entity.lastName}`.toLowerCase().includes(searchLower) ||
          // HN-F4-R4: identity numbers match only for callers allowed to see them.
          (filter.matchIdentityNumber === true &&
            entity.identityNumber.toLowerCase().includes(searchLower)),
      );
    }

    // Sort
    const sortBy = pagination.sortBy ?? 'lastName';
    const sortOrder = pagination.sortOrder ?? 'asc';
    items.sort((a, b) => {
      const aVal = String(a[sortBy as keyof StaffEntity] ?? '');
      const bVal = String(b[sortBy as keyof StaffEntity] ?? '');
      const cmp = aVal.localeCompare(bVal);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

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

  private dependents = new Map<string, Record<string, number>>();

  async findExistingIds(ids: readonly string[], tenantId: string): Promise<string[]> {
    return ids.filter(
      (id) => this.staff.get(id)?.tenantId === tenantId && !this.deletedIds.has(id),
    );
  }

  async purgeCreated(id: string, tenantId: string): Promise<void> {
    if (this.staff.get(id)?.tenantId === tenantId) {
      this.staff.delete(id);
      this.deletedIds.delete(id);
    }
  }

  /** Test helper: record a dependent HR row (e.g. a payroll line) for a staff member. */
  recordDependent(tenantId: string, staffId: string, kind: string): void {
    const key = `${tenantId}:${staffId}`;
    const counts = this.dependents.get(key) ?? {};
    counts[kind] = (counts[kind] ?? 0) + 1;
    this.dependents.set(key, counts);
  }

  async countDependents(id: string, tenantId: string): Promise<Record<string, number>> {
    return { ...(this.dependents.get(`${tenantId}:${id}`) ?? {}) };
  }

  async delete(id: string, tenantId: string): Promise<boolean> {
    const entity = this.staff.get(id);
    if (!entity || entity.tenantId !== tenantId || this.deletedIds.has(id)) {
      return false;
    }
    // PRC-L157: soft delete (archive), same as PrismaStaffRepository.delete.
    this.deletedIds.add(id);
    return true;
  }

  // Test helper
  clear(): void {
    this.staff.clear();
    this.deletedIds.clear();
  }
}
