/**
 * Institution Service
 *
 * Business logic for institution CRUD operations.
 * Handles validation, uniqueness enforcement, and deactivation rules.
 *
 * Requirements:
 * - 5.1: Create, update, deactivate institutions with classification
 * - 5.3: Validate required fields, unique code, unique name within area
 * - 5.4: Return structured error response on validation failure
 */
import {
  ConflictError,
  NotFoundError,
  BusinessRuleError,
  EntityStatus,
  ValidationError,
} from '@proctira/common';
import type { FieldError, PaginationOptions, PaginatedResult } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import type {
  InstitutionEntity,
  InstitutionFilter,
  InstitutionRepository,
  InstitutionStatusAuditFactory,
} from './institution-repository.js';
import {
  groupInstitutionLookups,
  type InstitutionLookupKind,
  type InstitutionLookups,
} from './lookup-catalogue.js';
import type { CreateInstitutionInput, UpdateInstitutionInput } from './schemas.js';

const LOOKUP_FIELDS: ReadonlyArray<{
  field: 'typeId' | 'sectorId' | 'ownershipId';
  kind: InstitutionLookupKind;
  label: string;
}> = [
  { field: 'typeId', kind: 'type', label: 'institution type' },
  { field: 'sectorId', kind: 'sector', label: 'sector' },
  { field: 'ownershipId', kind: 'ownership', label: 'ownership' },
];

/**
 * Service handling institution business logic.
 */
/**
 * PRC-L326: verified caller of a deactivate/reactivate, used for the
 * same-transaction status-change audit row.
 */
export interface InstitutionStatusAuditContext {
  actorId: string;
  actorName: string;
  ipAddress: string;
  /** Reason the caller gave (deactivate and reactivate both require one). */
  reason: string;
}

function statusAuditFactory(
  action: 'institution.deactivate' | 'institution.reactivate',
  ctx: InstitutionStatusAuditContext,
): InstitutionStatusAuditFactory {
  return (before, after) => ({
    tenantId: after.tenantId,
    entityType: 'institution',
    entityId: after.id,
    operation: 'UPDATE',
    beforeValues: { status: before.status, deactivationReason: before.deactivationReason },
    afterValues: {
      status: after.status,
      deactivationReason: after.deactivationReason,
      reason: ctx.reason,
    },
    metadata: { action, reason: ctx.reason, actorId: ctx.actorId },
    actorId: ctx.actorId,
    actorName: ctx.actorName,
    ipAddress: ctx.ipAddress,
  });
}

/**
 * PRC-L323: active staff assignments at an institution. `staff_assignments` is
 * owned by the staff service (Charter §32), so the gateway injects its count.
 */
export type ActiveStaffAssignmentCount = (
  tenantId: string,
  institutionId: string,
) => Promise<number>;

export interface InstitutionServiceOptions {
  /**
   * PRC-L323: staff-owned count of active assignments. When omitted, the
   * repository's `countActiveStaffAssignments` is used (in-memory tests).
   */
  countActiveStaffAssignments?: ActiveStaffAssignmentCount;
}

export class InstitutionService {
  private readonly countActiveStaffAssignments: ActiveStaffAssignmentCount;

  constructor(
    private readonly repository: InstitutionRepository,
    options: InstitutionServiceOptions = {},
  ) {
    this.countActiveStaffAssignments =
      options.countActiveStaffAssignments ??
      ((tenantId, institutionId) =>
        this.repository.countActiveStaffAssignments(institutionId, tenantId));
  }

  /**
   * PRC-L326: true when deactivate/reactivate write their audit row in the
   * status-change transaction (the route then writes no post-hoc row).
   */
  get supportsTransactionalStatusAudit(): boolean {
    return this.repository.supportsTransactionalAudit === true;
  }

  /**
   * FKB-047: the area must belong to this tenant. Another tenant's area and an unknown id
   * give the same 404 (the id-only FK would accept another tenant's area).
   */
  private async assertAreaInTenant(areaId: string, tenantId: string): Promise<void> {
    if (!(await this.repository.areaExists(areaId, tenantId))) {
      throw new NotFoundError(`Area with id '${areaId}' not found`);
    }
  }

  /**
   * PRC-M290: type/sector/ownership must be active catalogue ids of their kind
   * (db/sql/381). Only fields present in `input` are checked; update passes
   * only the fields it changes, so a row holding a legacy code stays editable.
   */
  private async assertLookupsInCatalogue(
    tenantId: string,
    input: Partial<Pick<CreateInstitutionInput, 'typeId' | 'sectorId' | 'ownershipId'>>,
  ): Promise<void> {
    const errors: FieldError[] = [];
    for (const { field, kind, label } of LOOKUP_FIELDS) {
      const id = input[field];
      if (id === undefined) continue;
      if (!(await this.repository.lookupExists(kind, id, tenantId))) {
        errors.push({ field, rule: 'catalogue', message: `Unknown ${label}` });
      }
    }
    if (errors.length > 0) {
      throw new ValidationError('Institution lookup values are not in the catalogue', errors);
    }
  }

  /** PRC-M290 / PRC-M155: type, sector and ownership options for the institution form. */
  async listLookups(tenantId: string): Promise<InstitutionLookups> {
    return groupInstitutionLookups(await this.repository.listLookups(tenantId));
  }

  /**
   * Create a new institution.
   *
   * Validates:
   * - Institution code is unique per-tenant (DB-enforced in production via
   *   `@@unique([tenantId, code])`; the in-memory test double now matches —
   *   PRC-M287)
   * - Institution name is unique within the assigned area
   *
   * @throws ConflictError if code or name+area already exists
   */
  async create(tenantId: string, input: CreateInstitutionInput): Promise<InstitutionEntity> {
    await this.assertAreaInTenant(input.areaId, tenantId);
    await this.assertLookupsInCatalogue(tenantId, input);

    // Check per-tenant uniqueness of institution code
    const existingByCode = await this.repository.findByCode(input.code, tenantId);
    if (existingByCode) {
      throw new ConflictError(`Institution with code '${input.code}' already exists`);
    }

    // Check name uniqueness within area
    const existingByName = await this.repository.findByNameInArea(
      input.name,
      input.areaId,
      tenantId,
    );
    if (existingByName) {
      throw new ConflictError(
        `Institution with name '${input.name}' already exists in the specified area`,
      );
    }

    const institution: Omit<InstitutionEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      code: input.code,
      areaId: input.areaId,
      typeId: input.typeId,
      sectorId: input.sectorId,
      ownershipId: input.ownershipId,
      status: EntityStatus.ACTIVE,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      address: input.address ?? null,
      contactPhone: input.contactPhone ?? null,
      contactEmail: input.contactEmail ?? null,
      deactivationReason: null,
      version: 1,
    };

    return this.repository.create(institution);
  }

  /**
   * Update an existing institution.
   *
   * Validates:
   * - Institution exists and belongs to the tenant
   * - If code is changed, new code is globally unique
   * - If name or area is changed, new name is unique within the area
   *
   * @throws NotFoundError if institution not found
   * @throws ConflictError if uniqueness constraints violated
   * @throws BusinessRuleError if institution is inactive and update is attempted
   */
  async update(
    tenantId: string,
    id: string,
    input: UpdateInstitutionInput,
  ): Promise<InstitutionEntity> {
    const existing = await this.repository.findById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Institution with id '${id}' not found`);
    }
    if (input.areaId !== undefined) {
      await this.assertAreaInTenant(input.areaId, tenantId);
    }
    // PRC-M290: re-sending the stored value is not a change, so it is not re-checked.
    await this.assertLookupsInCatalogue(tenantId, {
      typeId: input.typeId !== existing.typeId ? input.typeId : undefined,
      sectorId: input.sectorId !== existing.sectorId ? input.sectorId : undefined,
      ownershipId: input.ownershipId !== existing.ownershipId ? input.ownershipId : undefined,
    });

    // Check code uniqueness (per-tenant) if code is being changed
    if (input.code && input.code !== existing.code) {
      const existingByCode = await this.repository.findByCode(input.code, tenantId);
      if (existingByCode) {
        throw new ConflictError(`Institution with code '${input.code}' already exists`);
      }
    }

    // Check name uniqueness within area if name or area is being changed
    const newName = input.name ?? existing.name;
    const newAreaId = input.areaId ?? existing.areaId;
    if (input.name || input.areaId) {
      const existingByName = await this.repository.findByNameInArea(newName, newAreaId, tenantId);
      if (existingByName && existingByName.id !== id) {
        throw new ConflictError(
          `Institution with name '${newName}' already exists in the specified area`,
        );
      }
    }

    const updateData: Partial<InstitutionEntity> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.code !== undefined) updateData.code = input.code;
    if (input.areaId !== undefined) updateData.areaId = input.areaId;
    if (input.typeId !== undefined) updateData.typeId = input.typeId;
    if (input.sectorId !== undefined) updateData.sectorId = input.sectorId;
    if (input.ownershipId !== undefined) updateData.ownershipId = input.ownershipId;
    if (input.latitude !== undefined) updateData.latitude = input.latitude;
    if (input.longitude !== undefined) updateData.longitude = input.longitude;
    if (input.address !== undefined) updateData.address = input.address;
    if (input.contactPhone !== undefined) updateData.contactPhone = input.contactPhone;
    if (input.contactEmail !== undefined) updateData.contactEmail = input.contactEmail;

    // PRC-L322: optimistic lock — a null result here (after the findById
    // check above already confirmed the row exists) means another writer
    // updated it concurrently between the read and this write, not that the
    // row disappeared.
    const updated = await this.repository.update(id, tenantId, updateData, existing.version);
    if (!updated) {
      throw new ConflictError('Institution was modified concurrently; reload and retry');
    }

    return updated;
  }

  /**
   * Deactivate an institution.
   *
   * Sets status to INACTIVE and prevents new enrollments/assignments.
   * Per Requirement 5.1: deactivation sets status to inactive and prevents
   * new enrollments and staff assignments.
   *
   * PRC-L323 (owner decision 2026-11-21): refuses deactivation with a 409
   * that carries both counts while active (ENROLLED) enrollments or active
   * staff assignments (ACTIVE, not ended before today) exist, so students and
   * staff are never left attached to an inactive institution.
   *
   * PRC-L322: writes a compare-and-swap on the entity's `version` so two
   * concurrent read-check-write races produce a `ConflictError` instead of a
   * silent lost update.
   *
   * @throws NotFoundError if institution not found
   * @throws BusinessRuleError if institution is already inactive
   * @throws ConflictError if the institution has active enrollments or staff
   *   assignments, or was modified concurrently
   */
  async deactivate(
    tenantId: string,
    id: string,
    reason: string,
    audit?: InstitutionStatusAuditContext,
  ): Promise<InstitutionEntity> {
    const existing = await this.repository.findById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Institution with id '${id}' not found`);
    }

    if (existing.status === EntityStatus.INACTIVE) {
      throw new BusinessRuleError('Institution is already inactive');
    }

    const [activeEnrollments, activeStaffAssignments] = await Promise.all([
      this.repository.countActiveEnrollments(id, tenantId),
      this.countActiveStaffAssignments(tenantId, id),
    ]);
    if (activeEnrollments > 0 || activeStaffAssignments > 0) {
      throw new ConflictError(
        `Cannot deactivate institution: ${activeEnrollments} active enrollment(s) and ` +
          `${activeStaffAssignments} active staff assignment(s)`,
      );
    }

    const updated = await this.repository.update(
      id,
      tenantId,
      {
        status: EntityStatus.INACTIVE,
        deactivationReason: reason,
      },
      existing.version,
      audit ? statusAuditFactory('institution.deactivate', audit) : undefined,
    );

    if (!updated) {
      throw new ConflictError('Institution was modified concurrently; reload and retry');
    }

    return updated;
  }

  /**
   * Reactivate an institution.
   *
   * Only INACTIVE → ACTIVE. An already-active institution is a state conflict
   * (same family as a second deactivate). Clearing `deactivationReason` restores
   * the school to pickers and enrollment: `EnrollmentService` rejects creates
   * when status is not ACTIVE, and `isActive` is the shared guard. Deactivate
   * does not cascade enrollments, staff, or attendance rows, so reactivate
   * does not rewrite them.
   *
   * @throws NotFoundError if institution not found in this tenant
   * @throws BusinessRuleError if institution is not inactive
   */
  async reactivate(
    tenantId: string,
    id: string,
    audit?: InstitutionStatusAuditContext,
  ): Promise<InstitutionEntity> {
    const existing = await this.repository.findById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Institution with id '${id}' not found`);
    }

    if (existing.status !== EntityStatus.INACTIVE) {
      throw new BusinessRuleError('Institution is already active');
    }

    const updated = await this.repository.update(
      id,
      tenantId,
      {
        status: EntityStatus.ACTIVE,
        deactivationReason: null,
      },
      existing.version,
      audit ? statusAuditFactory('institution.reactivate', audit) : undefined,
    );

    if (!updated) {
      throw new ConflictError('Institution was modified concurrently; reload and retry');
    }

    return updated;
  }

  /**
   * Get a single institution by ID.
   *
   * @throws NotFoundError if institution not found
   */
  async getById(tenantId: string, id: string): Promise<InstitutionEntity> {
    const institution = await this.repository.findById(id, tenantId);
    if (!institution) {
      throw new NotFoundError(`Institution with id '${id}' not found`);
    }
    return institution;
  }

  /**
   * List institutions with pagination and filtering.
   */
  async list(
    tenantId: string,
    filter: InstitutionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<InstitutionEntity>> {
    return this.repository.list(tenantId, filter, pagination);
  }

  /**
   * Check if an institution is active (used by other services to prevent
   * enrollments/assignments to inactive institutions).
   */
  async isActive(tenantId: string, id: string): Promise<boolean> {
    const institution = await this.repository.findById(id, tenantId);
    if (!institution) {
      return false;
    }
    return institution.status === EntityStatus.ACTIVE;
  }
}
