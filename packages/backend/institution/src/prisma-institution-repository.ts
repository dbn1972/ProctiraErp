/**
 * Prisma Institution Repository
 *
 * Production implementation of {@link InstitutionRepository} backed by
 * PostgreSQL via Prisma. Every method runs inside {@link withTenantTransaction}
 * so the `app.current_tenant_id` RLS variable is bound on the same connection
 * that executes the query; `tenantId` is also kept in every `where` clause as
 * defense-in-depth.
 *
 * Schema mapping: the `institutions` table stores `type`/`sector`/`ownership`
 * as varchars and has no columns for latitude/longitude/address/contacts/
 * deactivation reason. The entity's `typeId`/`sectorId`/`ownershipId` map onto
 * those varchar columns, and the remaining profile fields are persisted inside
 * the existing `custom_data` JSONB column under a reserved `__profile` envelope,
 * stripped back out on read (mirrors PrismaStudentRepository).
 *
 * Global uniqueness: the schema enforces per-tenant uniqueness via
 * `@@unique([tenantId, code])`. `findByCode` (no tenantId in the interface)
 * cannot run under RLS, so it returns null and the database unique constraint
 * is the authoritative guard (a duplicate create surfaces as P2002 → 409).
 * `findByNameInArea` carries a tenantId and is implemented normally.
 */
import { NotFoundError, ValidationError } from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { withTenantTransaction } from '@proctira/database';
import type { Prisma, PrismaClient } from '@proctira/database';

import type {
  InstitutionEntity,
  InstitutionStatusAuditFactory,
  InstitutionTxnAuditPort,
  InstitutionFilter,
  InstitutionRepository,
} from './institution-repository.js';
import type { InstitutionLookupEntry, InstitutionLookupKind } from './lookup-catalogue.js';

const PROFILE_KEY = '__profile';

interface ProfileEnvelope {
  latitude: number | null;
  longitude: number | null;
  address: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  deactivationReason: string | null;
}

interface InstitutionRow {
  id: string;
  tenantId: string;
  name: string;
  code: string;
  areaId: string;
  type: string;
  sector: string;
  ownership: string;
  status: string;
  customData: unknown;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

function normalizeStatus(status: string): 'ACTIVE' | 'INACTIVE' {
  return status.toUpperCase() === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
}

function extractProfile(customData: unknown): {
  profile: ProfileEnvelope;
  userCustomData: Record<string, unknown>;
} {
  const raw =
    customData && typeof customData === 'object'
      ? { ...(customData as Record<string, unknown>) }
      : {};
  const rawProfile = (raw[PROFILE_KEY] ?? {}) as Partial<ProfileEnvelope>;
  delete raw[PROFILE_KEY];
  return {
    profile: {
      latitude: rawProfile.latitude ?? null,
      longitude: rawProfile.longitude ?? null,
      address: rawProfile.address ?? null,
      contactPhone: rawProfile.contactPhone ?? null,
      contactEmail: rawProfile.contactEmail ?? null,
      deactivationReason: rawProfile.deactivationReason ?? null,
    },
    userCustomData: raw,
  };
}

/**
 * PRC-M288: `userCustomData` is the non-profile keys already stored on the
 * row (extracted via {@link extractProfile} from the existing `custom_data`
 * read), not a field on `InstitutionEntity` itself (it has none). Passing it
 * explicitly keeps keys a tenant-specific extension wrote directly (e.g.
 * `boardCode`) intact across update/deactivate/reactivate instead of being
 * clobbered down to only the profile envelope.
 */
function buildCustomData(
  entity: Partial<InstitutionEntity>,
  userCustomData: Record<string, unknown>,
): Record<string, unknown> {
  const profile: ProfileEnvelope = {
    latitude: entity.latitude ?? null,
    longitude: entity.longitude ?? null,
    address: entity.address ?? null,
    contactPhone: entity.contactPhone ?? null,
    contactEmail: entity.contactEmail ?? null,
    deactivationReason: entity.deactivationReason ?? null,
  };
  return { ...userCustomData, [PROFILE_KEY]: profile };
}

/** PRC-L125: API sortBy → Prisma column (directory handled separately). */
const SORTABLE_FIELDS: Record<string, 'name' | 'code' | 'createdAt' | undefined> = {
  name: 'name',
  code: 'code',
  createdAt: 'createdAt',
};

function toEntity(row: InstitutionRow): InstitutionEntity {
  const { profile } = extractProfile(row.customData);
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    code: row.code,
    areaId: row.areaId,
    typeId: row.type,
    sectorId: row.sector,
    ownershipId: row.ownership,
    status: normalizeStatus(row.status),
    latitude: profile.latitude,
    longitude: profile.longitude,
    address: profile.address,
    contactPhone: profile.contactPhone,
    contactEmail: profile.contactEmail,
    deactivationReason: profile.deactivationReason,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const AREA_FK_CONSTRAINT = /institutions_area_id_(fkey|tenant_fk)/;

/**
 * FKB-047: an area FK violation (Prisma P2003 on the id-only `_fkey` or the tenant-composite
 * `_tenant_fk`, e.g. an area deleted after the service lookup) becomes the same 404 the
 * tenant-scoped lookup gives. Anything else is rethrown unchanged.
 */
function rethrowAreaFkViolation(error: unknown, areaId: string): never {
  const prismaErr = error as { code?: string; meta?: unknown; message?: string } | null;
  if (
    prismaErr?.code === 'P2003' &&
    AREA_FK_CONSTRAINT.test(`${JSON.stringify(prismaErr.meta ?? {})} ${prismaErr.message ?? ''}`)
  ) {
    throw new NotFoundError(`Area with id '${areaId}' not found`);
  }
  throw error;
}

export class PrismaInstitutionRepository implements InstitutionRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly txnAudit?: InstitutionTxnAuditPort,
  ) {}

  /** PRC-L326: only a repository wired with a port audits in-transaction. */
  get supportsTransactionalAudit(): boolean {
    return Boolean(this.txnAudit);
  }

  async create(
    data: Omit<InstitutionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<InstitutionEntity> {
    return withTenantTransaction(this.prisma, data.tenantId, async (tx) => {
      const row = (await tx.institution
        .create({
          data: {
            id: data.id,
            tenantId: data.tenantId,
            name: data.name,
            code: data.code,
            areaId: data.areaId,
            type: data.typeId,
            sector: data.sectorId,
            ownership: data.ownershipId,
            status: data.status,
            customData: buildCustomData(data, {}) as Prisma.InputJsonValue,
          },
        })
        .catch((error: unknown) => rethrowAreaFkViolation(error, data.areaId))) as InstitutionRow;
      return toEntity(row);
    });
  }

  /**
   * PRC-L322: when `expectedVersion` is provided, the write is a
   * compare-and-swap (`updateMany` scoped by `id`, `tenantId`, and
   * `version = expectedVersion`, incrementing `version` on success) —
   * returns `null` on no match (version mismatch) instead of throwing, so
   * the caller can tell "modified concurrently" apart from "not found" by
   * the earlier existence check already having passed. When
   * `expectedVersion` is omitted, behavior is unchanged (plain update, no
   * version check, other call sites unaffected).
   */
  async update(
    id: string,
    tenantId: string,
    data: Partial<InstitutionEntity>,
    expectedVersion?: number,
    audit?: InstitutionStatusAuditFactory,
  ): Promise<InstitutionEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const existing = (await tx.institution.findFirst({
        where: { id, tenantId, deletedAt: null },
      })) as InstitutionRow | null;
      if (!existing) return null;

      const { userCustomData } = extractProfile(existing.customData);
      const current = toEntity(existing);
      const merged: InstitutionEntity = { ...current };
      const mergedRecord = merged as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        if (
          key === 'id' ||
          key === 'tenantId' ||
          key === 'createdAt' ||
          key === 'updatedAt' ||
          key === 'version'
        ) {
          continue;
        }
        mergedRecord[key] = value;
      }

      const updateWhere: Record<string, unknown> = { id };
      if (expectedVersion !== undefined) {
        updateWhere['version'] = expectedVersion;
      }
      const result = await tx.institution
        .updateMany({
          where: updateWhere as Prisma.InstitutionWhereInput,
          data: {
            name: merged.name,
            code: merged.code,
            areaId: merged.areaId,
            type: merged.typeId,
            sector: merged.sectorId,
            ownership: merged.ownershipId,
            status: merged.status,
            customData: buildCustomData(merged, userCustomData) as Prisma.InputJsonValue,
            version: { increment: 1 },
          },
        })
        .catch((error: unknown) => rethrowAreaFkViolation(error, merged.areaId));
      if (result.count === 0) {
        // Either the row vanished between findFirst and here, or (when
        // expectedVersion was passed) the version no longer matches — a
        // concurrent writer won the race.
        return null;
      }

      const row = (await tx.institution.findFirst({
        where: { id, tenantId },
      })) as InstitutionRow;
      const updated = toEntity(row);
      // PRC-L326: the audit row shares this transaction — a throwing port rolls the
      // status change back, so no unaudited deactivate/reactivate can commit.
      if (audit && this.txnAudit) {
        await this.txnAudit.appendAuditInTxn(
          {
            // The port passes static, parameterised SQL only (PRC-L386 no-runtime-DDL gate).
            query: async (text: string, values: unknown[] = []) => ({
              rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values),
            }),
          },
          audit(current, updated),
        );
      }
      return updated;
    });
  }

  async areaExists(areaId: string, tenantId: string): Promise<boolean> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const count = await tx.geographicArea.count({
        where: { id: areaId, tenantId, deletedAt: null },
      });
      return count > 0;
    });
  }

  async findById(id: string, tenantId: string): Promise<InstitutionEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.institution.findFirst({
        where: { id, tenantId, deletedAt: null },
      })) as InstitutionRow | null;
      return row ? toEntity(row) : null;
    });
  }

  /**
   * PRC-M287: `tenantId` is accepted (and ignored) for interface parity with
   * the in-memory double; this still always returns `null` under RLS. The
   * database `@@unique([tenantId, code])` constraint remains the
   * authoritative duplicate guard — a duplicate create surfaces as P2002.
   */
  async findByCode(_code: string, _tenantId: string): Promise<InstitutionEntity | null> {
    return null;
  }

  async findByNameInArea(
    name: string,
    areaId: string,
    tenantId: string,
  ): Promise<InstitutionEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.institution.findFirst({
        where: { tenantId, areaId, name, deletedAt: null },
      })) as InstitutionRow | null;
      return row ? toEntity(row) : null;
    });
  }

  async list(
    tenantId: string,
    filter: InstitutionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<InstitutionEntity>> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where: Record<string, unknown> = { tenantId, deletedAt: null };
      if (filter.areaId) where.areaId = filter.areaId;
      // Seeds store `active` / `inactive`; the domain filter uses ACTIVE / INACTIVE.
      if (filter.status) where.status = { equals: filter.status, mode: 'insensitive' };
      if (filter.search) {
        where.OR = [
          { name: { contains: filter.search, mode: 'insensitive' } },
          { code: { contains: filter.search, mode: 'insensitive' } },
        ];
      }

      const page = Math.max(1, pagination.page ?? 1);
      const pageSize = Math.max(1, Math.min(pagination.pageSize ?? 20, 100));
      const skip = (page - 1) * pageSize;

      const sortBy = pagination.sortBy ?? 'name';
      const sortOrder = pagination.sortOrder ?? 'asc';
      if (sortOrder !== 'asc' && sortOrder !== 'desc') {
        throw new ValidationError(`Unsupported sortOrder '${String(sortOrder)}'`, [
          { field: 'sortOrder', rule: 'enum', message: 'sortOrder must be asc or desc' },
        ]);
      }
      let totalItems: number;
      let rows: InstitutionRow[];
      if (sortBy === 'directory') {
        // PRC-L125: active schools by code, then inactive by code — both pages
        // are fetched with SQL ordering + skip/take instead of loading the tenant.
        const inactive = { status: { equals: 'inactive', mode: 'insensitive' } };
        const activeWhere = { AND: [where, { NOT: inactive }] };
        const inactiveWhere = { AND: [where, inactive] };
        const [activeCount, inactiveCount] = await Promise.all([
          tx.institution.count({ where: activeWhere as Prisma.InstitutionWhereInput }),
          tx.institution.count({ where: inactiveWhere as Prisma.InstitutionWhereInput }),
        ]);
        totalItems = activeCount + inactiveCount;
        const orderBy = [{ code: 'asc' as const }, { id: 'asc' as const }];
        const activeRows =
          skip < activeCount
            ? ((await tx.institution.findMany({
                where: activeWhere as Prisma.InstitutionWhereInput,
                orderBy,
                skip,
                take: pageSize,
              })) as InstitutionRow[])
            : [];
        const remaining = pageSize - activeRows.length;
        const inactiveRows =
          remaining > 0 && inactiveCount > 0
            ? ((await tx.institution.findMany({
                where: inactiveWhere as Prisma.InstitutionWhereInput,
                orderBy,
                skip: Math.max(0, skip - activeCount),
                take: remaining,
              })) as InstitutionRow[])
            : [];
        rows = [...activeRows, ...inactiveRows];
      } else {
        const field = SORTABLE_FIELDS[sortBy];
        if (!field) {
          throw new ValidationError(`Unsupported sortBy '${sortBy}'`, [
            {
              field: 'sortBy',
              rule: 'enum',
              message: 'sortBy must be one of name, code, createdAt, directory',
            },
          ]);
        }
        const [count, found] = await Promise.all([
          tx.institution.count({ where }),
          tx.institution.findMany({
            where,
            orderBy: [{ [field]: sortOrder }, { id: 'asc' }],
            skip,
            take: pageSize,
          }),
        ]);
        totalItems = count;
        rows = found as InstitutionRow[];
      }
      return {
        data: rows.map(toEntity),
        meta: {
          page,
          pageSize,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
        },
      };
    });
  }

  async countActiveEnrollments(institutionId: string, tenantId: string): Promise<number> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      return tx.enrollment.count({
        where: { institutionId, tenantId, status: 'ENROLLED' },
      });
    });
  }

  /**
   * PRC-L323: not the production source. `staff_assignments` is owned by the
   * staff service (Charter §32); the gateway injects its count into
   * `InstitutionService` (`countActiveStaffAssignments` option), so this
   * fallback is only reached by a standalone boot without the staff domain.
   */
  async countActiveStaffAssignments(_institutionId: string, _tenantId: string): Promise<number> {
    return 0;
  }

  /**
   * PRC-M290: `institution_lookup_catalogue` (381) is a platform-global table
   * (no tenant_id, no RLS). Read through the tenant transaction like every other
   * query here; the GUC does not filter it.
   */
  async listLookups(tenantId: string): Promise<InstitutionLookupEntry[]> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = await tx.$queryRaw<InstitutionLookupEntry[]>`
        SELECT id::text AS id, kind, code, name
          FROM institution_lookup_catalogue
         WHERE active
         ORDER BY kind, sort_order, name`;
      return rows.map((row) => ({ id: row.id, kind: row.kind, code: row.code, name: row.name }));
    });
  }

  async lookupExists(kind: InstitutionLookupKind, id: string, tenantId: string): Promise<boolean> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ found: number }>>`
        SELECT 1 AS found
          FROM institution_lookup_catalogue
         WHERE id::text = ${id} AND kind = ${kind} AND active
         LIMIT 1`;
      return rows.length > 0;
    });
  }
}
