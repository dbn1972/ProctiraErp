/**
 * Staff Service
 *
 * Business logic for staff CRUD operations.
 * Handles validation, uniqueness enforcement, and custom fields.
 *
 * Requirements:
 * - 7.1: Manage staff records including personal information, qualifications, employment history, position
 * - 7.6: Support custom fields via JSONB custom_data column
 * - 7.7: Validate required fields (name, DOB, identity number, contact, position); unique identity number
 */
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
  EntityStatus,
  ValidationError,
} from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import { readOffboardMeta, type StaffOffboardMeta } from './offboard-meta.js';
import type { OffboardStaffInput } from './offboard-schemas.js';
import type { CreateStaffInput, UpdateStaffInput } from './schemas.js';
import { emitStaffAudit, type StaffAuditOptions } from './staff-audit.js';
import type {
  StaffAuditDirective,
  StaffEntity,
  StaffFilter,
  StaffOffboardRecord,
  StaffRepository,
  StaffTransactionScope,
} from './staff-repository.js';

export interface StaffOffboardStatusView {
  staffId: string;
  employmentStatus: 'ACTIVE' | 'INACTIVE';
  offboardStatus: 'active' | 'offboarded';
  effectiveDate: string | null;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
}

/**
 * PRC-M013: request-scoped actor context so a staff PII mutation can write its
 * audit row in the SAME transaction (via {@link StaffAuditDirective}). Supplied
 * by the route from the verified JWT only (never trusted headers).
 */
export interface StaffAuditActor {
  actorId: string | null;
  ipAddress: string | null;
  requestId: string | null;
}

/** PRC-M371: keys beginning with '__' are server-owned (e.g. __offboard, __profile). */
const RESERVED_CUSTOM_DATA_PREFIX = '__';

function assertNoReservedCustomDataKeys(customData: Record<string, unknown> | null | undefined) {
  if (!customData) return;
  const reserved = Object.keys(customData).filter((key) =>
    key.startsWith(RESERVED_CUSTOM_DATA_PREFIX),
  );
  if (reserved.length > 0) {
    throw new ValidationError('customData contains reserved keys', [
      {
        field: 'customData',
        rule: 'reserved',
        message: `Keys starting with "${RESERVED_CUSTOM_DATA_PREFIX}" are reserved: ${reserved.join(', ')}`,
      },
    ]);
  }
}

/** Server-owned keys from the stored customData, preserved across client replaces. */
function reservedCustomData(
  customData: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(customData ?? {})) {
    if (key.startsWith(RESERVED_CUSTOM_DATA_PREFIX)) out[key] = value;
  }
  return out;
}

/**
 * Service handling staff business logic.
 */
export class StaffService {
  constructor(
    private readonly repository: StaffRepository,
    /** PRC-M544: offboarding is audited (no sink: unchanged behaviour). */
    private readonly options: StaffAuditOptions = {},
  ) {}

  /**
   * PRC-M013: true when the repository writes the staff mutation audit row in the
   * same transaction as the mutation. When true the service passes a
   * {@link StaffAuditDirective} to the repo and must NOT also emit a post-hoc
   * durable audit row for that mutation (the gateway sink skips it).
   */
  private get transactionalAudit(): boolean {
    return this.repository.supportsTransactionalAudit === true;
  }

  /** PRC-M013: build the same-transaction audit directive from the actor + change. */
  private buildAuditDirective(
    operation: StaffAuditDirective['operation'],
    actor: StaffAuditActor | undefined,
    beforeValues: Record<string, unknown> | null,
    afterValues: Record<string, unknown> | null,
    action: string,
  ): StaffAuditDirective | undefined {
    if (!this.transactionalAudit) return undefined;
    return {
      operation,
      beforeValues,
      afterValues,
      metadata: { regulated: `staff.${action}`, action },
      actorId: actor?.actorId ?? null,
      ipAddress: actor?.ipAddress ?? null,
      requestId: actor?.requestId ?? null,
    };
  }

  /**
   * Create a new staff record.
   *
   * Validates:
   * - Identity number is unique among the tenant's live staff (PRC-L152)
   *
   * @throws ConflictError if identity number already exists
   */
  async create(tenantId: string, input: CreateStaffInput): Promise<StaffEntity> {
    return this.repository.create(await this.buildNewStaff(tenantId, input));
  }

  /** PRC-L153/L246: true when staff + dependent rows can share one DB transaction. */
  supportsTransactions(): boolean {
    return typeof this.repository.withTransaction === 'function';
  }

  /**
   * PRC-L153/L246: run `fn` in one tenant transaction; `scope.createStaff` validates like
   * {@link create}. Any throw rolls back every write made through the scope.
   */
  async withTransaction<T>(
    tenantId: string,
    fn: (scope: {
      createStaff(input: CreateStaffInput): Promise<StaffEntity>;
      executor: StaffTransactionScope['executor'];
    }) => Promise<T>,
  ): Promise<T> {
    if (!this.repository.withTransaction) {
      throw new Error('Staff repository does not support transactions');
    }
    return this.repository.withTransaction(tenantId, async (scope) =>
      fn({
        createStaff: async (input) => scope.create(await this.buildNewStaff(tenantId, input)),
        executor: scope.executor,
      }),
    );
  }

  private async buildNewStaff(
    tenantId: string,
    input: CreateStaffInput,
  ): Promise<Omit<StaffEntity, 'createdAt' | 'updatedAt'>> {
    // PRC-M371: applies to single create and transactional (import) create alike.
    assertNoReservedCustomDataKeys(input.customData);
    // PRC-L152: identity numbers are unique among the tenant's live staff.
    const existingByIdentity = await this.repository.findByIdentityNumber(
      input.identityNumber,
      tenantId,
    );
    if (existingByIdentity) {
      throw new ConflictError(
        `Staff with identity number '${input.identityNumber}' already exists`,
      );
    }
    return {
      id: uuidv4(),
      tenantId,
      firstName: input.firstName,
      lastName: input.lastName,
      dateOfBirth: input.dateOfBirth,
      identityNumber: input.identityNumber,
      contactPhone: input.contactPhone,
      contactEmail: input.contactEmail ?? null,
      position: input.position,
      status: EntityStatus.ACTIVE,
      customData: input.customData ?? null,
    };
  }

  /**
   * Update an existing staff record.
   *
   * Validates:
   * - Staff exists and belongs to the tenant
   * - If identity number is changed, it is unique among the tenant's live staff
   *
   * @throws NotFoundError if staff not found
   * @throws ConflictError if identity number uniqueness violated
   */
  async update(
    tenantId: string,
    id: string,
    input: UpdateStaffInput,
    actor?: StaffAuditActor,
  ): Promise<StaffEntity> {
    assertNoReservedCustomDataKeys(input.customData);
    const existing = await this.repository.findById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }

    // Check identity number uniqueness if being changed
    if (input.identityNumber && input.identityNumber !== existing.identityNumber) {
      const existingByIdentity = await this.repository.findByIdentityNumber(
        input.identityNumber,
        tenantId,
      );
      if (existingByIdentity && existingByIdentity.id !== id) {
        throw new ConflictError(
          `Staff with identity number '${input.identityNumber}' already exists`,
        );
      }
    }

    const updateData: Partial<StaffEntity> = {};
    if (input.firstName !== undefined) updateData.firstName = input.firstName;
    if (input.lastName !== undefined) updateData.lastName = input.lastName;
    if (input.dateOfBirth !== undefined) updateData.dateOfBirth = input.dateOfBirth;
    if (input.identityNumber !== undefined) updateData.identityNumber = input.identityNumber;
    if (input.contactPhone !== undefined) updateData.contactPhone = input.contactPhone;
    if (input.contactEmail !== undefined) updateData.contactEmail = input.contactEmail;
    if (input.position !== undefined) updateData.position = input.position;
    if (input.customData !== undefined) {
      // PRC-M371: client keys replace user data; server-owned keys survive.
      const reserved = reservedCustomData(existing.customData);
      updateData.customData = { ...input.customData, ...reserved };
    }

    // PRC-M013: PII fields changed by this update (no raw values echoed to the
    // audit metadata beyond the before/after envelope the chain stores).
    const changedFields = Object.keys(updateData);
    const directive = this.buildAuditDirective(
      'UPDATE',
      actor,
      { fields: changedFields },
      { fields: changedFields },
      'update',
    );
    const updated = await this.repository.update(id, tenantId, updateData, directive);
    if (!updated) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }
    // PRC-M013: durable audit is written in-transaction by the repository. When
    // the repo cannot (in-memory), emit the post-hoc sink so no mutation is
    // silently unaudited.
    if (!directive) {
      await emitStaffAudit(this.options.auditSink, {
        tenantId,
        action: 'staff.update',
        entityType: 'staff',
        entityId: id,
        actorId: actor?.actorId ?? null,
        operation: 'UPDATE',
        before: { fields: changedFields },
        after: { fields: changedFields },
      });
    }

    return updated;
  }

  /**
   * Get a single staff record by ID.
   *
   * @throws NotFoundError if staff not found
   */
  async getById(tenantId: string, id: string): Promise<StaffEntity> {
    const staff = await this.repository.findById(id, tenantId);
    if (!staff) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }
    return staff;
  }

  /**
   * List staff with pagination and filtering.
   * Supports full-text search on staff name and identity number.
   */
  async list(
    tenantId: string,
    filter: StaffFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StaffEntity>> {
    return this.repository.list(tenantId, filter, pagination);
  }

  /**
   * PRC-H090: enforce school-scope on a write (update/delete/offboard). When the
   * caller is bound to a set of institutions (not a tenant-wide admin), the
   * target staff member must be assigned to at least one of them, else the
   * write is rejected. Returns silently for tenant-wide callers (empty/undefined
   * scope) and when the repository cannot resolve assignments.
   *
   * @throws NotFoundError when the target is outside the caller's institutions
   *   (404, not 403, to avoid leaking existence of other-school staff).
   */
  async assertStaffWritableInInstitutions(
    tenantId: string,
    staffId: string,
    allowedInstitutions: readonly string[] | undefined,
  ): Promise<void> {
    if (!allowedInstitutions || allowedInstitutions.length === 0) return; // tenant-wide
    if (!this.repository.findInstitutionIds) return; // repo cannot scope
    const staffInstitutions = await this.repository.findInstitutionIds(tenantId, staffId);
    const allowed = new Set(allowedInstitutions);
    if (!staffInstitutions.some((i) => allowed.has(i))) {
      throw new NotFoundError(`Staff with id '${staffId}' not found`);
    }
  }

  /**
   * PRC-H089: every staff member of the tenant. Uses keyset iteration when the repository
   * supports it; otherwise walks offset pages and fails if the fetched count disagrees
   * with totalItems (repositories clamp pageSize, so a single page is never enough).
   */
  async listAll(tenantId: string): Promise<StaffEntity[]> {
    const batch = 500;
    if (this.repository.listAfterId) {
      const out: StaffEntity[] = [];
      let afterId: string | null = null;
      for (;;) {
        const rows = await this.repository.listAfterId(tenantId, afterId, batch);
        out.push(...rows);
        if (rows.length < batch) return out;
        afterId = rows[rows.length - 1]!.id;
      }
    }
    const all: StaffEntity[] = [];
    let page = 1;
    let totalItems = 0;
    let totalPages = 1;
    do {
      const result = await this.repository.list(
        tenantId,
        {},
        { page, pageSize: 100, sortBy: 'id', sortOrder: 'asc' },
      );
      all.push(...result.data);
      totalItems = result.meta.totalItems;
      totalPages = result.meta.totalPages;
      page += 1;
    } while (page <= totalPages);
    const unique = new Map(all.map((s) => [s.id, s]));
    if (all.length !== totalItems || unique.size !== totalItems) {
      throw new BusinessRuleError(
        `Staff fetch incomplete: fetched ${unique.size} of ${totalItems} staff; aborted`,
      );
    }
    return Array.from(unique.values());
  }

  /**
   * PRC-L153: verify a batch of staff ids belongs to the tenant (one query when supported).
   * @throws NotFoundError naming the first missing id
   */
  async assertStaffExist(tenantId: string, ids: readonly string[]): Promise<void> {
    const unique = [...new Set(ids)];
    let existing: Set<string>;
    if (this.repository.findExistingIds) {
      existing = new Set(await this.repository.findExistingIds(unique, tenantId));
    } else {
      existing = new Set<string>();
      for (const id of unique) {
        if (await this.repository.findById(id, tenantId)) existing.add(id);
      }
    }
    const missing = unique.find((id) => !existing.has(id));
    if (missing) throw new NotFoundError(`Staff with id '${missing}' not found`);
  }

  /** PRC-L153: compensating removal of a row created earlier in the same request. */
  async purgeCreated(tenantId: string, id: string): Promise<void> {
    if (this.repository.purgeCreated) {
      await this.repository.purgeCreated(id, tenantId);
    } else {
      await this.repository.delete(id, tenantId);
    }
  }

  /**
   * Delete a staff record.
   *
   * @throws NotFoundError if staff not found
   */
  async delete(tenantId: string, id: string, actor?: StaffAuditActor): Promise<void> {
    // PRC-L157: block delete when HR/payroll history references this staff member.
    if (this.repository.countDependents) {
      const counts = await this.repository.countDependents(id, tenantId);
      const kinds = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([kind]) => kind);
      if (kinds.length > 0) {
        throw new ConflictError(
          `Staff with id '${id}' has dependent records (${kinds.join(', ')}); offboard the staff member instead of deleting`,
        );
      }
    }
    // PRC-M013: durable audit on the same transaction as the soft-delete.
    const directive = this.buildAuditDirective('DELETE', actor, { id }, null, 'delete');
    const deleted = await this.repository.delete(id, tenantId, directive);
    if (!deleted) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }
    if (!directive) {
      await emitStaffAudit(this.options.auditSink, {
        tenantId,
        action: 'staff.delete',
        entityType: 'staff',
        entityId: id,
        actorId: actor?.actorId ?? null,
        operation: 'DELETE',
        before: { id },
        after: null,
      });
    }
  }

  /**
   * Thin offboard status stub (P1-HR): mark staff INACTIVE and record metadata.
   * Does not run IT revoke, asset return, final pay, or contract termination.
   *
   * @throws NotFoundError if staff not found for tenant
   * @throws ConflictError if already offboarded
   */
  async offboard(
    tenantId: string,
    id: string,
    input: OffboardStaffInput,
    decidedBy: string,
    actor?: StaffAuditActor,
  ): Promise<StaffOffboardStatusView> {
    const existing = await this.repository.findById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }

    const prior =
      (await this.repository.findOffboardRecord(id, tenantId)) ??
      readOffboardMeta(existing.customData);
    if (prior || existing.status === EntityStatus.INACTIVE) {
      throw new ConflictError(`Staff with id '${id}' is already inactive/offboarded`);
    }

    const meta: StaffOffboardMeta = {
      status: 'offboarded',
      effectiveDate: input.effectiveDate,
      reason: input.reason?.trim() ? input.reason.trim() : null,
      decidedBy,
      decidedAt: new Date().toISOString(),
    };

    // PRC-M013: offboarding audit on the same transaction as the write; actor
    // defaults to the decider when no request context is threaded.
    const directive = this.buildAuditDirective(
      'UPDATE',
      actor ?? { actorId: decidedBy, ipAddress: null, requestId: null },
      { status: existing.status },
      { status: 'INACTIVE', effectiveDate: meta.effectiveDate, reason: meta.reason },
      'offboard',
    );

    // PRC-M381: one conditional write; a concurrent offboard that already won
    // (offboard_status set) makes this write a no-op.
    const updated = await this.repository.markOffboarded(id, tenantId, meta, directive);
    if (!updated) {
      const current = await this.repository.findById(id, tenantId);
      if (!current) {
        throw new NotFoundError(`Staff with id '${id}' not found`);
      }
      throw new ConflictError(`Staff with id '${id}' is already inactive/offboarded`);
    }
    // PRC-M013: when the repository wrote the audit row in-transaction, do NOT
    // emit a second post-hoc durable row. Keep the post-hoc path for in-memory.
    if (!directive) {
      await emitStaffAudit(this.options.auditSink, {
        tenantId,
        action: 'staff.offboard',
        entityType: 'staff',
        entityId: id,
        actorId: decidedBy,
        operation: 'UPDATE',
        before: { status: existing.status },
        after: { status: updated.status, effectiveDate: meta.effectiveDate, reason: meta.reason },
      });
    }

    return this.toOffboardView(updated, meta);
  }

  /**
   * Read thin offboard status for a staff member.
   *
   * @throws NotFoundError if staff not found for tenant
   */
  async getOffboardStatus(tenantId: string, id: string): Promise<StaffOffboardStatusView> {
    const staff = await this.repository.findById(id, tenantId);
    if (!staff) {
      throw new NotFoundError(`Staff with id '${id}' not found`);
    }
    return this.toOffboardView(staff, await this.repository.findOffboardRecord(id, tenantId));
  }

  /**
   * PRC-M381: the offboard columns are authoritative; customData.__offboard is
   * the fallback for rows written by an older build before db/sql/260's backfill.
   */
  private toOffboardView(
    staff: StaffEntity,
    record: StaffOffboardRecord | null,
  ): StaffOffboardStatusView {
    const meta = record ?? readOffboardMeta(staff.customData);
    if (!meta) {
      return {
        staffId: staff.id,
        employmentStatus: staff.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
        offboardStatus: 'active',
        effectiveDate: null,
        reason: null,
        decidedBy: null,
        decidedAt: null,
      };
    }
    return {
      staffId: staff.id,
      employmentStatus: staff.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      offboardStatus: 'offboarded',
      effectiveDate: meta.effectiveDate,
      reason: meta.reason,
      decidedBy: meta.decidedBy,
      decidedAt: meta.decidedAt,
    };
  }
}
