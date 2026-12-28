/**
 * Institution Repository Interface
 *
 * Defines the data access contract for institution operations.
 * Implementations can use Prisma, in-memory stores, or other backends.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import type { InstitutionLookupEntry, InstitutionLookupKind } from './lookup-catalogue.js';

/**
 * Institution entity as stored in the database.
 */
export interface InstitutionEntity {
  id: string;
  tenantId: string;
  name: string;
  code: string;
  areaId: string;
  typeId: string;
  sectorId: string;
  ownershipId: string;
  status: 'ACTIVE' | 'INACTIVE';
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  deactivationReason: string | null;
  /** PRC-L322: optimistic-lock version, incremented on every update. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Filter options for listing institutions.
 */
export interface InstitutionFilter {
  areaId?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  search?: string;
}

/**
 * PRC-L326 (owner decision 2026-11-21: fail-closed): the deactivate/reactivate
 * audit row is written in the same transaction as the status change, so a
 * failed audit write rolls the status change back. This package takes no
 * dependency on `@proctira/backend-audit`; the gateway supplies the real
 * `appendAuditEntryOnClient` through {@link InstitutionTxnAuditPort}. Mirrors
 * the staff `StaffTxnAuditPort` (PRC-M013).
 */
export interface InstitutionStatusAuditEvent {
  tenantId: string;
  entityType: 'institution';
  entityId: string;
  operation: 'UPDATE';
  beforeValues: Record<string, unknown>;
  afterValues: Record<string, unknown>;
  metadata: Record<string, unknown>;
  /** JWT `sub` of the caller. */
  actorId: string;
  actorName: string;
  ipAddress: string;
}

/** Structural client over the mutation's own transaction (no database client import). */
export interface InstitutionTxnAuditClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface InstitutionTxnAuditPort {
  /** Append the audit row on the caller's transaction client. */
  appendAuditInTxn(
    client: InstitutionTxnAuditClient,
    event: InstitutionStatusAuditEvent,
  ): Promise<void>;
}

/** PRC-L326: builds the audit event from the row before and after the update (same txn). */
export type InstitutionStatusAuditFactory = (
  before: InstitutionEntity,
  after: InstitutionEntity,
) => InstitutionStatusAuditEvent;

/**
 * Repository interface for institution data access.
 */
export interface InstitutionRepository {
  /**
   * PRC-L326: true only when the repository writes the status-change audit row
   * inside the update transaction (Postgres repository wired with a
   * {@link InstitutionTxnAuditPort}).
   */
  readonly supportsTransactionalAudit?: boolean;
  /** Create a new institution */
  create(data: Omit<InstitutionEntity, 'createdAt' | 'updatedAt'>): Promise<InstitutionEntity>;

  /**
   * Update an existing institution.
   *
   * PRC-L322: when `expectedVersion` is provided, the update is a
   * compare-and-swap against the row's current `version` — returns `null`
   * (instead of throwing) when the version does not match, so the caller can
   * distinguish "not found" from "modified concurrently." When omitted,
   * behavior is unchanged (plain update, no version check).
   */
  update(
    id: string,
    tenantId: string,
    data: Partial<InstitutionEntity>,
    expectedVersion?: number,
    /**
     * PRC-L326: when set and {@link supportsTransactionalAudit} is true, the
     * audit row is appended in the update transaction; a throwing audit write
     * rolls the update back.
     */
    audit?: InstitutionStatusAuditFactory,
  ): Promise<InstitutionEntity | null>;

  /** Find an institution by ID within a tenant */
  findById(id: string, tenantId: string): Promise<InstitutionEntity | null>;

  /**
   * FKB-047: true when the geographic area exists (not deleted) in this tenant. Another
   * tenant's area and an unknown id both answer false.
   */
  areaExists(areaId: string, tenantId: string): Promise<boolean>;

  /**
   * Find an institution by code within a tenant.
   *
   * PRC-M287: the database enforces per-tenant uniqueness
   * (`@@unique([tenantId, code])`), so the in-memory test double scopes by
   * tenant too (it previously enforced a stricter global uniqueness that
   * production never had).
   */
  findByCode(code: string, tenantId: string): Promise<InstitutionEntity | null>;

  /** Find an institution by name within a specific area and tenant */
  findByNameInArea(
    name: string,
    areaId: string,
    tenantId: string,
  ): Promise<InstitutionEntity | null>;

  /** List institutions with pagination and filtering */
  list(
    tenantId: string,
    filter: InstitutionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<InstitutionEntity>>;

  /** Count active enrollments for an institution (used for deactivation check) */
  countActiveEnrollments(institutionId: string, tenantId: string): Promise<number>;

  /** Count active staff assignments for an institution (used for deactivation check) */
  countActiveStaffAssignments(institutionId: string, tenantId: string): Promise<number>;

  /** PRC-M290: active type/sector/ownership catalogue rows, in display order. */
  listLookups(tenantId: string): Promise<InstitutionLookupEntry[]>;

  /** PRC-M290: whether `id` is an active catalogue row of `kind`. */
  lookupExists(kind: InstitutionLookupKind, id: string, tenantId: string): Promise<boolean>;
}
