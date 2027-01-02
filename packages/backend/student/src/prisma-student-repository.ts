/**
 * Prisma Student Repository
 *
 * Production implementation of {@link StudentRepository} backed by PostgreSQL
 * via Prisma. Every method runs inside {@link withTenantTransaction} so that the
 * `app.current_tenant_id` RLS variable is bound on the same connection that
 * executes the query — without this, Row-Level Security would return zero rows
 * (see the helper's docs for why). `tenantId` is also kept in every `where`
 * clause as defense-in-depth, so isolation holds even if RLS is ever disabled.
 *
 * Schema note: the Prisma `students` table does not (yet) have columns for
 * `nationality`, `contacts`, `guardians`, or `identityDocuments`. To satisfy the
 * full {@link StudentEntity} contract without a schema migration, those fields are
 * persisted inside the existing `custom_data` JSONB column under a reserved
 * `__profile` envelope, and stripped back out on read so callers never see it
 * mixed into their own custom data. The production-grade alternative is dedicated
 * columns/child tables (Phase 1 of the wiring plan); this keeps the repository
 * self-contained and fully functional in the meantime.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { NotFoundError } from '@proctira/common';
import { withTenantTransaction } from '@proctira/database';
import type { Prisma, PrismaClient, TenantTransactionOptions } from '@proctira/database';

import {
  admissionNoOf,
  formatAdmissionNumber,
  rethrowUniqueViolation,
} from './admission-number.js';
import type {
  StudentAuditDirective,
  StudentContact,
  StudentEntity,
  StudentFilter,
  StudentGuardian,
  StudentPlacement,
  IdentityDocument,
  StudentBulkWrite,
  StudentBulkWriteResult,
  StudentImportMatchKeys,
  StudentRepository,
  StudentSearchOptions,
  StudentTxnAuditClient,
  StudentTxnAuditEvent,
  StudentTxnAuditPort,
  StudentUpdateOptions,
} from './student-repository.js';
import { StaleStudentUpdateError, updatedAtMatches } from './student-repository.js';

/** Reserved key under `custom_data` that holds structured profile fields. */
const PROFILE_KEY = '__profile';

/** PRT-T09-5: rows per set-based INSERT / UPDATE (8 bind parameters per row). */
const BULK_INSERT_CHUNK = 500;
const BULK_TX_BASE_TIMEOUT_MS = 15_000;
const BULK_TX_PER_ROW_MS = 50;
const BULK_TX_MAX_TIMEOUT_MS = 10 * 60_000;

/**
 * PRT-T09-5: a bulk transaction's timeout grows with the batch (15 s plus 50 ms
 * per row, at most 10 minutes) instead of Prisma's fixed 5 s default.
 */
export function bulkWriteTransactionOptions(rows: number): TenantTransactionOptions {
  return {
    maxWait: 10_000,
    timeout: Math.min(BULK_TX_MAX_TIMEOUT_MS, BULK_TX_BASE_TIMEOUT_MS + rows * BULK_TX_PER_ROW_MS),
  };
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Scalar columns that may be used for `ORDER BY` in list queries. */
const SORTABLE_COLUMNS = new Set([
  'firstName',
  'lastName',
  'dateOfBirth',
  'gender',
  'nationalId',
  'createdAt',
  'updatedAt',
]);

interface ProfileEnvelope {
  nationality: string | null;
  contacts: StudentContact[];
  guardians: StudentGuardian[];
  identityDocuments: IdentityDocument[];
}

/** Minimal shape of a `students` row this repository reads back. */
interface StudentRow {
  id: string;
  tenantId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: Date;
  gender: string;
  nationalId: string | null;
  customData: unknown;
  createdAt: Date;
  updatedAt: Date;
  /** PRC-M031: present when the query included {@link placementInclude}. */
  enrollments?: PlacementRow[];
}

/** PRC-M031: the enrollment columns (and names) the placement include reads. */
interface PlacementRow {
  institutionId: string;
  gradeId: string;
  classId: string | null;
  grade?: { name: string } | null;
  class?: { name: string } | null;
}

/**
 * PRC-M031: include the student's current placement: the newest enrollment that
 * matches the list's enrollment filter, or the newest ENROLLED one without a filter.
 */
function placementInclude(filter: StudentFilter = {}): Record<string, unknown> {
  return {
    enrollments: {
      where: enrollmentMatch(filter) ?? { status: 'ENROLLED' },
      orderBy: [{ enrolledAt: 'desc' }, { createdAt: 'desc' }],
      take: 1,
      select: {
        institutionId: true,
        gradeId: true,
        classId: true,
        grade: { select: { name: true } },
        class: { select: { name: true } },
      },
    },
  };
}

function toPlacement(rows: PlacementRow[] | undefined): StudentPlacement | null | undefined {
  if (rows === undefined) return undefined;
  const row = rows[0];
  if (!row) return null;
  return {
    institutionId: row.institutionId,
    gradeId: row.gradeId,
    gradeName: row.grade?.name ?? null,
    classId: row.classId ?? null,
    className: row.class?.name ?? null,
  };
}

function toIsoDate(value: Date): string {
  // `date_of_birth` is a date-only column; normalize to YYYY-MM-DD.
  return value.toISOString().slice(0, 10);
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
      nationality: rawProfile.nationality ?? null,
      contacts: rawProfile.contacts ?? [],
      guardians: rawProfile.guardians ?? [],
      identityDocuments: rawProfile.identityDocuments ?? [],
    },
    userCustomData: raw,
  };
}

function buildCustomData(entity: {
  customData?: Record<string, unknown>;
  nationality?: string | null;
  contacts?: StudentContact[];
  guardians?: StudentGuardian[];
  identityDocuments?: IdentityDocument[];
}): Record<string, unknown> {
  const profile: ProfileEnvelope = {
    nationality: entity.nationality ?? null,
    contacts: entity.contacts ?? [],
    guardians: entity.guardians ?? [],
    identityDocuments: entity.identityDocuments ?? [],
  };
  return { ...(entity.customData ?? {}), [PROFILE_KEY]: profile };
}

function toEntity(row: StudentRow): StudentEntity {
  const { profile, userCustomData } = extractProfile(row.customData);
  return {
    id: row.id,
    tenantId: row.tenantId,
    firstName: row.firstName,
    lastName: row.lastName,
    dateOfBirth: toIsoDate(row.dateOfBirth),
    gender: row.gender,
    nationalId: row.nationalId ?? null,
    nationality: profile.nationality,
    contacts: profile.contacts,
    guardians: profile.guardians,
    identityDocuments: profile.identityDocuments,
    customData: userCustomData,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.enrollments !== undefined ? { placement: toPlacement(row.enrollments) } : {}),
  };
}

type StudentTx = Parameters<Parameters<typeof withTenantTransaction>[2]>[0];

export class PrismaStudentRepository implements StudentRepository {
  constructor(
    private readonly prisma: PrismaClient,
    /**
     * PRC-M013: when provided, student PII mutations (update / delete) write the
     * durable audit row on the mutation's own transaction. A throwing port rolls
     * the mutation back. Injected by the gateway (see `domain-plugins.ts`); the
     * student package stays free of `@proctira/backend-audit` (dependency
     * inversion, same shape as the staff `StaffTxnAuditPort`).
     */
    private readonly txnAudit?: StudentTxnAuditPort,
  ) {}

  /** PRC-M013: advertise same-transaction audit so the service skips the post-hoc sink. */
  get supportsTransactionalAudit(): boolean {
    return Boolean(this.txnAudit);
  }

  /**
   * PRC-M013: append the audit row on the mutation's own transaction client so a
   * failed audit append rolls the student mutation back. No-op when no port or
   * no directive (the in-memory path keeps the post-hoc sink).
   */
  private async appendAuditInTxn(
    tx: StudentTx,
    tenantId: string,
    entityId: string,
    audit: StudentAuditDirective | undefined,
  ): Promise<void> {
    if (!this.txnAudit || !audit) return;
    const client: StudentTxnAuditClient = {
      // The audit port passes static, parameterised DML only; routed through the
      // same transaction so the no-runtime-DDL gate (PRC-L386) sees static SQL.
      query: async (text: string, values: unknown[] = []) => ({
        rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values),
      }),
    };
    const event: StudentTxnAuditEvent = {
      tenantId,
      entityType: 'student',
      entityId,
      operation: audit.operation,
      beforeValues: audit.beforeValues,
      afterValues: audit.afterValues,
      metadata: audit.metadata,
      actorId: audit.actorId,
      ipAddress: audit.ipAddress,
      requestId: audit.requestId,
    };
    await this.txnAudit.appendAuditInTxn(client, event);
  }

  async create(data: Omit<StudentEntity, 'createdAt' | 'updatedAt'>): Promise<StudentEntity> {
    try {
      return await this.createInTx(data);
    } catch (err) {
      // PRC-L365: duplicate admission number / national ID -> 409; tx rolled back.
      rethrowUniqueViolation(
        err,
        'Student with this admission number or national ID already exists',
      );
    }
  }

  private createInTx(data: Omit<StudentEntity, 'createdAt' | 'updatedAt'>): Promise<StudentEntity> {
    return withTenantTransaction(this.prisma, data.tenantId, (tx) => this.createWith(tx, data));
  }

  /**
   * PRC-M384: all-or-nothing import batch in a single tenant transaction —
   * any unique violation or missing update target rolls back every row.
   *
   * PRT-T09-5: creates are inserted set-based (one INSERT per
   * {@link BULK_INSERT_CHUNK} rows, then one admission-number UPDATE per chunk)
   * and the transaction timeout is sized to the batch. One statement pair per
   * row under Prisma's default 5 s interactive timeout failed at about 400 rows.
   */
  async bulkWrite(tenantId: string, ops: StudentBulkWrite): Promise<StudentBulkWriteResult> {
    for (const data of ops.creates) {
      if (data.tenantId !== tenantId) throw new Error('bulkWrite tenant mismatch');
    }
    try {
      return await withTenantTransaction(
        this.prisma,
        tenantId,
        async (tx) => {
          const created = await this.createManyWith(tx, tenantId, ops);
          const updated: StudentEntity[] = [];
          for (const { id, data, expectedUpdatedAt } of ops.updates) {
            const row = await this.updateWith(
              tx,
              id,
              tenantId,
              data,
              expectedUpdatedAt ? { expectedUpdatedAt } : undefined,
            );
            if (!row) throw new NotFoundError(`Student with id '${id}' not found`);
            updated.push(row);
          }
          return { created, updated };
        },
        bulkWriteTransactionOptions(ops.creates.length + ops.updates.length),
      );
    } catch (err) {
      rethrowUniqueViolation(
        err,
        'Student with this admission number or national ID already exists',
      );
    }
  }

  /**
   * PRT-T09-5 / PRT-T09-7: insert the batch's creates set-based, then write every
   * admission number (given, or allocated here) in one UPDATE per chunk. The
   * tenant's admission counter is advanced once, after the inserts, by the number
   * of creates that need one, so its row lock is held only until the commit and a
   * rolled-back batch issues no numbers.
   */
  private async createManyWith(
    tx: StudentTx,
    tenantId: string,
    ops: StudentBulkWrite,
  ): Promise<StudentEntity[]> {
    if (ops.creates.length === 0) return [];
    const created: StudentEntity[] = [];
    for (const chunk of chunked(ops.creates, BULK_INSERT_CHUNK)) {
      const rows = (await tx.student.createManyAndReturn({
        data: chunk.map((data) => ({
          id: data.id,
          tenantId: data.tenantId,
          firstName: data.firstName,
          lastName: data.lastName,
          dateOfBirth: new Date(data.dateOfBirth),
          gender: data.gender,
          nationalId: data.nationalId,
          customData: buildCustomData(data) as Prisma.InputJsonValue,
        })),
      })) as StudentRow[];
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const data of chunk) {
        const row = byId.get(data.id);
        if (!row) throw new Error(`bulkWrite: student '${data.id}' was not inserted`);
        created.push(toEntity(row));
      }
    }

    const needNumbers = ops.allocateAdmissionNumbers
      ? created.filter((entity) => !admissionNoOf(entity.customData))
      : [];
    if (needNumbers.length > 0) {
      const counter = await tx.$queryRaw<Array<{ last_value: bigint | number }>>`
        INSERT INTO student_admission_counters (tenant_id, last_value, updated_at)
        VALUES (${tenantId}::uuid, ${needNumbers.length}, now())
        ON CONFLICT (tenant_id) DO UPDATE
          SET last_value = student_admission_counters.last_value + ${needNumbers.length},
              updated_at = now()
        RETURNING last_value
      `;
      const last = Number(counter[0]?.last_value ?? needNumbers.length);
      const first = last - needNumbers.length + 1;
      needNumbers.forEach((entity, index) => {
        const admissionNo = formatAdmissionNumber(first + index);
        entity.customData = {
          ...(entity.customData ?? {}),
          admissionNo,
          admissionNumber: admissionNo,
        };
      });
    }

    const numbered = created.flatMap((entity) => {
      const admissionNo = admissionNoOf(entity.customData);
      return admissionNo ? [{ id: entity.id, admissionNo }] : [];
    });
    for (const chunk of chunked(numbered, BULK_INSERT_CHUNK)) {
      // Migration 063 is applied: never swallow (a failed statement aborts the tx).
      // custom_data keeps the number too, as StudentService.create writes it.
      await tx.$executeRaw`
        UPDATE students AS s
           SET admission_number = v.admission_no,
               custom_data = COALESCE(s.custom_data, '{}'::jsonb)
                 || jsonb_build_object('admissionNo', v.admission_no, 'admissionNumber', v.admission_no)
          FROM unnest(${chunk.map((n) => n.id)}::uuid[], ${chunk.map((n) => n.admissionNo)}::text[])
               AS v(id, admission_no)
         WHERE s.id = v.id AND s.tenant_id = ${tenantId}::uuid
      `;
    }
    return created;
  }

  /**
   * PRT-T09-6: the import's duplicate candidates in one transaction, with one
   * national-id query and one name + date-of-birth join per chunk of keys.
   */
  async findImportMatches(
    tenantId: string,
    keys: StudentImportMatchKeys,
  ): Promise<StudentEntity[]> {
    const nationalIds = [...new Set(keys.nationalIds)];
    const nameDob = keys.nameDob.map((k) => ({
      firstName: k.firstName.trim().toLowerCase(),
      lastName: k.lastName.trim().toLowerCase(),
      dateOfBirth: k.dateOfBirth,
    }));
    if (nationalIds.length === 0 && nameDob.length === 0) return [];
    return withTenantTransaction(
      this.prisma,
      tenantId,
      async (tx) => {
        const rows = new Map<string, StudentRow>();
        for (const chunk of chunked(nationalIds, BULK_INSERT_CHUNK)) {
          const found = (await tx.student.findMany({
            where: { tenantId, deletedAt: null, nationalId: { in: chunk } },
          })) as StudentRow[];
          for (const row of found) rows.set(row.id, row);
        }
        for (const chunk of chunked(nameDob, BULK_INSERT_CHUNK)) {
          const ids = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT DISTINCT s.id::text AS id
              FROM students AS s
              JOIN unnest(
                     ${chunk.map((k) => k.firstName)}::text[],
                     ${chunk.map((k) => k.lastName)}::text[],
                     ${chunk.map((k) => k.dateOfBirth)}::date[]
                   ) AS k(first_name, last_name, date_of_birth)
                ON lower(btrim(s.first_name)) = k.first_name
               AND lower(btrim(s.last_name)) = k.last_name
               AND s.date_of_birth = k.date_of_birth
             WHERE s.tenant_id = ${tenantId}::uuid AND s.deleted_at IS NULL
          `;
          const missing = ids.map((r) => r.id).filter((id) => !rows.has(id));
          if (missing.length === 0) continue;
          const found = (await tx.student.findMany({
            where: { tenantId, deletedAt: null, id: { in: missing } },
          })) as StudentRow[];
          for (const row of found) rows.set(row.id, row);
        }
        return [...rows.values()]
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
          .map(toEntity);
      },
      bulkWriteTransactionOptions(nationalIds.length + nameDob.length),
    );
  }

  private async createWith(
    tx: StudentTx,
    data: Omit<StudentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<StudentEntity> {
    {
      const customData = buildCustomData(data) as Prisma.InputJsonValue;
      const row = (await tx.student.create({
        data: {
          id: data.id,
          tenantId: data.tenantId,
          firstName: data.firstName,
          lastName: data.lastName,
          dateOfBirth: new Date(data.dateOfBirth),
          gender: data.gender,
          nationalId: data.nationalId,
          customData,
        },
      })) as StudentRow;

      const admissionNo = admissionNoOf(data.customData);
      if (admissionNo) {
        // Migration 063 is applied: never swallow (a failed statement aborts the tx).
        await tx.$executeRaw`
          UPDATE students
             SET admission_number = ${admissionNo}
           WHERE id = ${data.id}::uuid AND tenant_id = ${data.tenantId}::uuid
        `;
      }

      return toEntity(row);
    }
  }

  async update(
    id: string,
    tenantId: string,
    data: Partial<StudentEntity>,
    options?: StudentUpdateOptions,
    audit?: StudentAuditDirective,
  ): Promise<StudentEntity | null> {
    try {
      return await this.updateInTx(id, tenantId, data, options, audit);
    } catch (err) {
      rethrowUniqueViolation(
        err,
        'Student with this admission number or national ID already exists',
      );
    }
  }

  private updateInTx(
    id: string,
    tenantId: string,
    data: Partial<StudentEntity>,
    options?: StudentUpdateOptions,
    audit?: StudentAuditDirective,
  ): Promise<StudentEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, (tx) =>
      this.updateWith(tx, id, tenantId, data, options, audit),
    );
  }

  private async updateWith(
    tx: StudentTx,
    id: string,
    tenantId: string,
    data: Partial<StudentEntity>,
    options?: StudentUpdateOptions,
    audit?: StudentAuditDirective,
  ): Promise<StudentEntity | null> {
    if (options?.expectedUpdatedAt) {
      // PRC-L365: lock the row so the precondition check and the write are
      // atomic against a concurrent update in another transaction.
      await tx.$queryRaw`
        SELECT 1 FROM students
         WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
         FOR UPDATE
      `;
    }
    {
      const existingRow = (await tx.student.findFirst({
        where: { id, tenantId, deletedAt: null },
      })) as StudentRow | null;
      if (!existingRow) {
        return null;
      }
      if (
        options?.expectedUpdatedAt &&
        !updatedAtMatches(existingRow.updatedAt, options.expectedUpdatedAt)
      ) {
        throw new StaleStudentUpdateError(id);
      }

      // Merge the partial update over the current entity, ignoring immutable
      // fields and any explicit `undefined` so callers can omit untouched keys.
      const current = toEntity(existingRow);
      const merged: StudentEntity = { ...current };
      const mergedRecord = merged as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        if (key === 'id' || key === 'tenantId' || key === 'createdAt' || key === 'updatedAt') {
          continue;
        }
        mergedRecord[key] = value;
      }

      const row = (await tx.student.update({
        where: { id },
        data: {
          firstName: merged.firstName,
          lastName: merged.lastName,
          dateOfBirth: new Date(merged.dateOfBirth),
          gender: merged.gender,
          nationalId: merged.nationalId,
          customData: buildCustomData(merged) as Prisma.InputJsonValue,
        },
      })) as StudentRow;
      // PRC-L365: keep the first-class admission_number column in sync.
      const nextAdmissionNo = admissionNoOf(merged.customData);
      if (nextAdmissionNo !== admissionNoOf(current.customData)) {
        await tx.$executeRaw`
          UPDATE students
             SET admission_number = ${nextAdmissionNo}
           WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
        `;
      }
      // PRC-M013: write the audit row in the SAME transaction; a throwing port
      // rolls the student update back.
      await this.appendAuditInTxn(tx, tenantId, id, audit);
      return toEntity(row);
    }
  }

  async findById(id: string, tenantId: string): Promise<StudentEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.student.findFirst({
        where: { id, tenantId, deletedAt: null },
        include: placementInclude(),
      })) as StudentRow | null;
      return row ? toEntity(row) : null;
    });
  }

  async findByNationalId(nationalId: string, tenantId: string): Promise<StudentEntity | null> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const row = (await tx.student.findFirst({
        where: { nationalId, tenantId, deletedAt: null },
      })) as StudentRow | null;
      return row ? toEntity(row) : null;
    });
  }

  async list(
    tenantId: string,
    filter: StudentFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StudentEntity>> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where = buildListWhere(tenantId, filter);
      const orderBy = buildOrderBy(pagination);
      const { skip, take } = buildPageWindow(pagination);

      const [totalItems, rows] = await Promise.all([
        tx.student.count({ where }),
        tx.student.findMany({ where, orderBy, skip, take, include: placementInclude(filter) }),
      ]);

      return toPage(rows as StudentRow[], totalItems, pagination);
    });
  }

  async search(
    tenantId: string,
    query: string,
    pagination: PaginationOptions,
    options: StudentSearchOptions = {},
  ): Promise<PaginatedResult<StudentEntity>> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      const where = buildSearchWhere(tenantId, query, options.matchNationalId === true);
      const { skip, take } = buildPageWindow(pagination);

      const [totalItems, rows] = await Promise.all([
        tx.student.count({ where }),
        tx.student.findMany({
          where,
          orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
          skip,
          take,
          include: placementInclude(),
        }),
      ]);

      return toPage(rows as StudentRow[], totalItems, pagination);
    });
  }

  async delete(id: string, tenantId: string, audit?: StudentAuditDirective): Promise<boolean> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      // Soft delete: only rows that exist within the tenant and aren't already
      // deleted are affected. `count` tells us whether anything changed.
      const result = await tx.student.updateMany({
        where: { id, tenantId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      const deleted = result.count > 0;
      // PRC-M013: audit the delete in the SAME transaction only when a row was
      // actually soft-deleted; a throwing port rolls the delete back.
      if (deleted) {
        await this.appendAuditInTxn(tx, tenantId, id, audit);
      }
      return deleted;
    });
  }

  async allocateAdmissionNumber(tenantId: string): Promise<string> {
    return withTenantTransaction(this.prisma, tenantId, async (tx) => {
      // Monotonic counter under the tenant RLS session (W2-SIS-01).
      const rows = await tx.$queryRaw<Array<{ last_value: bigint | number }>>`
        INSERT INTO student_admission_counters (tenant_id, last_value, updated_at)
        VALUES (${tenantId}::uuid, 1, now())
        ON CONFLICT (tenant_id) DO UPDATE
          SET last_value = student_admission_counters.last_value + 1,
              updated_at = now()
        RETURNING last_value
      `;
      return formatAdmissionNumber(Number(rows[0]?.last_value ?? 1));
    });
  }
}

// ---------------------------------------------------------------------------
// Query builders (pure helpers — no DB access, easy to unit test in isolation)
// ---------------------------------------------------------------------------

function buildListWhere(tenantId: string, filter: StudentFilter): Record<string, unknown> {
  const where: Record<string, unknown> = { tenantId, deletedAt: null };
  if (filter.gender) {
    where.gender = filter.gender;
  }
  if (filter.search) {
    where.OR = nameOrNationalIdMatch(filter.search, filter.matchNationalId === true);
  }
  if (filter.ids) {
    where.id = { in: filter.ids };
  }
  // PRC-M148: institution, grade and status match one enrollment row. The
  // enrollments table has no deleted_at column, so the relation filter must not
  // name one (Prisma rejects unknown fields at query time).
  const enrollment = enrollmentMatch(filter);
  if (enrollment) where.enrollments = { some: enrollment };
  return where;
}

/** PRC-M148: the one-row enrollment predicate for the list filters, or null when unset. */
function enrollmentMatch(filter: StudentFilter): Record<string, unknown> | null {
  if (!filter.institutionId && !filter.gradeId && !filter.enrollmentStatus) return null;
  const enrollment: Record<string, unknown> = { status: filter.enrollmentStatus ?? 'ENROLLED' };
  if (filter.institutionId) enrollment.institutionId = filter.institutionId;
  if (filter.gradeId) enrollment.gradeId = filter.gradeId;
  return enrollment;
}

function buildSearchWhere(
  tenantId: string,
  query: string,
  matchNationalId: boolean,
): Record<string, unknown> {
  // Each whitespace-separated term must match the first name, last name, or
  // (when allowed) national id, case-insensitively. This makes "John Smith" match
  // a student named John Smith, while a single term still does a broad contains match.
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return { tenantId, deletedAt: null };
  }
  return {
    tenantId,
    deletedAt: null,
    AND: terms.map((term) => ({ OR: nameOrNationalIdMatch(term, matchNationalId) })),
  };
}

/**
 * HN-F4-R3: `nationalId` is matched only when the caller may view it; otherwise a
 * role that sees masked national IDs could still confirm one by searching for it.
 */
function nameOrNationalIdMatch(
  term: string,
  matchNationalId: boolean,
): Array<Record<string, unknown>> {
  const contains = { contains: term, mode: 'insensitive' as const };
  const match: Array<Record<string, unknown>> = [{ firstName: contains }, { lastName: contains }];
  if (matchNationalId) match.push({ nationalId: contains });
  return match;
}

function buildOrderBy(pagination: PaginationOptions): Record<string, 'asc' | 'desc'> {
  const sortBy =
    pagination.sortBy && SORTABLE_COLUMNS.has(pagination.sortBy) ? pagination.sortBy : 'lastName';
  const sortOrder = pagination.sortOrder ?? 'asc';
  return { [sortBy]: sortOrder };
}

function buildPageWindow(pagination: PaginationOptions): {
  skip: number;
  take: number;
} {
  return {
    skip: (pagination.page - 1) * pagination.pageSize,
    take: pagination.pageSize,
  };
}

function toPage(
  rows: StudentRow[],
  totalItems: number,
  pagination: PaginationOptions,
): PaginatedResult<StudentEntity> {
  return {
    data: rows.map(toEntity),
    meta: {
      page: pagination.page,
      pageSize: pagination.pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pagination.pageSize),
    },
  };
}
