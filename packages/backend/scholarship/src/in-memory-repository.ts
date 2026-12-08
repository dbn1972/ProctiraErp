/**
 * In-Memory Scholarship Repository
 *
 * Used for unit testing without database dependencies.
 * Implements the ScholarshipRepository interface with Map-based stores.
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { majorUnitsNumberFromCents, DEFAULT_CURRENCY } from '@proctira/common';

import type { ScholarshipTxClient } from './scholarship-fee-outbox.js';
import type {
  ScholarshipProgramEntity,
  ScholarshipApplicationEntity,
  DisbursementEntity,
  ComplianceRecordEntity,
  ProgramFilter,
  ApplicationFilter,
  DisbursementFilter,
  UtilizationReportFilter,
  UtilizationReportData,
  ScholarshipRepository,
  ApproveApplicationCommand,
  ApproveApplicationOutcome,
} from './scholarship-repository.js';
import {
  APPROVABLE_APPLICATION_STATUSES,
  ProgramCodeConflictError,
} from './scholarship-repository.js';
import {
  buildUtilizationReport,
  inUtilizationRange,
  type UtilizationAppAggregate,
  type UtilizationDisbursementAggregate,
} from './utilization-report.js';

export class InMemoryScholarshipRepository implements ScholarshipRepository {
  private programs: Map<string, ScholarshipProgramEntity> = new Map();
  private applications: Map<string, ScholarshipApplicationEntity> = new Map();
  private disbursements: Map<string, DisbursementEntity> = new Map();
  private complianceRecords: Map<string, ComplianceRecordEntity> = new Map();

  // ─── Program Operations ──────────────────────────────────────────────────

  async createProgram(
    data: Omit<ScholarshipProgramEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<ScholarshipProgramEntity> {
    this.assertProgramCodeFree(data.tenantId, data.code ?? null, data.id);
    const now = new Date();
    const entity: ScholarshipProgramEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.programs.set(entity.id, entity);
    return entity;
  }

  /** PRC-M482: mirrors scholarship_programs_tenant_code_uidx (db/sql/333). */
  private assertProgramCodeFree(tenantId: string, code: string | null, selfId: string): void {
    if (!code) return;
    for (const program of this.programs.values()) {
      if (program.tenantId === tenantId && program.id !== selfId && program.code === code) {
        throw new ProgramCodeConflictError(code);
      }
    }
  }

  async updateProgram(
    id: string,
    tenantId: string,
    data: Partial<ScholarshipProgramEntity>,
  ): Promise<ScholarshipProgramEntity | null> {
    const existing = this.programs.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    if (data.code !== undefined) this.assertProgramCodeFree(tenantId, data.code, id);
    const updated: ScholarshipProgramEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.programs.set(id, updated);
    return updated;
  }

  async findProgramById(id: string, tenantId: string): Promise<ScholarshipProgramEntity | null> {
    const entity = this.programs.get(id);
    if (!entity || entity.tenantId !== tenantId) {
      return null;
    }
    return entity;
  }

  async listPrograms(
    tenantId: string,
    filter: ProgramFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipProgramEntity>> {
    let items = Array.from(this.programs.values()).filter((entity) => entity.tenantId === tenantId);

    if (filter.status) {
      items = items.filter((entity) => entity.status === filter.status);
    }
    if (filter.search) {
      const searchLower = filter.search.toLowerCase();
      items = items.filter((entity) => entity.name.toLowerCase().includes(searchLower));
    }

    // Sort
    const sortBy = pagination.sortBy ?? 'createdAt';
    const sortOrder = pagination.sortOrder ?? 'desc';
    items.sort((a, b) => {
      const aVal = String(a[sortBy as keyof ScholarshipProgramEntity] ?? '');
      const bVal = String(b[sortBy as keyof ScholarshipProgramEntity] ?? '');
      const cmp = aVal.localeCompare(bVal);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    const totalItems = items.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize) || 1;
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = items.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: { page: pagination.page, pageSize: pagination.pageSize, totalItems, totalPages },
    };
  }

  async deleteProgram(id: string, tenantId: string): Promise<boolean> {
    const existing = this.programs.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return false;
    }
    this.programs.delete(id);
    return true;
  }

  // ─── Application Operations ──────────────────────────────────────────────

  async createApplication(
    data: Omit<ScholarshipApplicationEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<ScholarshipApplicationEntity> {
    const now = new Date();
    const entity: ScholarshipApplicationEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.applications.set(entity.id, entity);
    return entity;
  }

  async updateApplication(
    id: string,
    tenantId: string,
    data: Partial<ScholarshipApplicationEntity>,
  ): Promise<ScholarshipApplicationEntity | null> {
    const existing = this.applications.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    const updated: ScholarshipApplicationEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.applications.set(id, updated);
    return updated;
  }

  async findApplicationById(
    id: string,
    tenantId: string,
  ): Promise<ScholarshipApplicationEntity | null> {
    const entity = this.applications.get(id);
    if (!entity || entity.tenantId !== tenantId) {
      return null;
    }
    return entity;
  }

  async listApplications(
    tenantId: string,
    filter: ApplicationFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipApplicationEntity>> {
    let items = Array.from(this.applications.values()).filter(
      (entity) => entity.tenantId === tenantId,
    );

    if (filter.programId) {
      items = items.filter((e) => e.programId === filter.programId);
    }
    if (filter.applicantId) {
      items = items.filter((e) => e.applicantId === filter.applicantId);
    }
    if (filter.applicantIds) {
      const wanted = new Set(filter.applicantIds);
      items = items.filter((e) => wanted.has(e.applicantId));
    }
    if (filter.institutionId) {
      items = items.filter((e) => e.institutionId === filter.institutionId);
    }
    if (filter.status) {
      items = items.filter((e) => e.status === filter.status);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      const wanted = new Set(filter.statuses);
      items = items.filter((e) => wanted.has(e.status));
    }
    if (filter.areaId) {
      items = items.filter((e) => e.areaId === filter.areaId);
    }
    if (filter.gender) {
      items = items.filter((e) => e.gender === filter.gender);
    }

    const sortBy = pagination.sortBy ?? 'createdAt';
    const sortOrder = pagination.sortOrder ?? 'desc';
    items.sort((a, b) => {
      const aVal = String(a[sortBy as keyof ScholarshipApplicationEntity] ?? '');
      const bVal = String(b[sortBy as keyof ScholarshipApplicationEntity] ?? '');
      const cmp = aVal.localeCompare(bVal);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    const totalItems = items.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize) || 1;
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = items.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: { page: pagination.page, pageSize: pagination.pageSize, totalItems, totalPages },
    };
  }

  /**
   * PRC-H083: the whole check-and-write runs without an `await`, so on the
   * single JS thread it cannot interleave with another approval.
   */
  async approveApplicationAtomic(
    id: string,
    tenantId: string,
    command: ApproveApplicationCommand,
  ): Promise<ApproveApplicationOutcome> {
    const application = this.applications.get(id);
    if (!application || application.tenantId !== tenantId) {
      return { kind: 'application_not_found' };
    }
    const program = this.programs.get(application.programId);
    if (!program || program.tenantId !== tenantId) return { kind: 'program_not_found' };
    if (!APPROVABLE_APPLICATION_STATUSES.includes(application.status)) {
      return { kind: 'invalid_status', status: application.status };
    }
    if (program.usedSlots >= program.totalSlots) return { kind: 'no_slots' };

    const now = new Date();
    const updatedProgram: ScholarshipProgramEntity = {
      ...program,
      usedSlots: program.usedSlots + 1,
      updatedAt: now,
    };
    const updatedApplication: ScholarshipApplicationEntity = {
      ...application,
      status: 'approved',
      reviewedAt: command.reviewedAt,
      reviewerId: command.reviewerId,
      reviewNotes: command.reviewNotes,
      updatedAt: now,
    };
    let disbursement: DisbursementEntity | null = null;
    if (command.firstDisbursement) {
      disbursement = {
        id: command.firstDisbursement.id,
        tenantId,
        applicationId: id,
        amount: majorUnitsNumberFromCents(program.amountPerRecipientCents),
        amountCents: program.amountPerRecipientCents,
        scheduledDate: command.firstDisbursement.scheduledDate,
        paidDate: null,
        paymentStatus: 'scheduled',
        paymentMethod: null,
        transactionReference: null,
        notes: command.firstDisbursement.notes,
        createdAt: now,
        updatedAt: now,
      };
    }
    this.programs.set(program.id, updatedProgram);
    this.applications.set(id, updatedApplication);
    if (disbursement) this.disbursements.set(disbursement.id, disbursement);
    return {
      kind: 'approved',
      application: updatedApplication,
      program: updatedProgram,
      disbursement,
    };
  }

  async countApplicationsByProgram(programId: string, tenantId: string): Promise<number> {
    return Array.from(this.applications.values()).filter(
      (e) =>
        e.programId === programId &&
        e.tenantId === tenantId &&
        e.status !== 'withdrawn' &&
        e.status !== 'rejected',
    ).length;
  }

  async findApplicationByApplicantAndProgram(
    applicantId: string,
    programId: string,
    tenantId: string,
  ): Promise<ScholarshipApplicationEntity | null> {
    for (const entity of this.applications.values()) {
      if (
        entity.applicantId === applicantId &&
        entity.programId === programId &&
        entity.tenantId === tenantId &&
        entity.status !== 'withdrawn'
      ) {
        return entity;
      }
    }
    return null;
  }

  // ─── Disbursement Operations ─────────────────────────────────────────────

  async createDisbursement(
    data: Omit<DisbursementEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<DisbursementEntity> {
    const now = new Date();
    const entity: DisbursementEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.disbursements.set(entity.id, entity);
    return entity;
  }

  async updateDisbursement(
    id: string,
    tenantId: string,
    data: Partial<DisbursementEntity>,
    inTx?: (tx: ScholarshipTxClient) => Promise<void>,
  ): Promise<DisbursementEntity | null> {
    const existing = this.disbursements.get(id);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    // PRC-H084: run the in-transaction side effect first; a throw leaves the row untouched.
    if (inTx) await inTx(null);
    const updated: DisbursementEntity = {
      ...existing,
      ...data,
      id: existing.id,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.disbursements.set(id, updated);
    return updated;
  }

  async findDisbursementById(id: string, tenantId: string): Promise<DisbursementEntity | null> {
    const entity = this.disbursements.get(id);
    if (!entity || entity.tenantId !== tenantId) {
      return null;
    }
    return entity;
  }

  async listDisbursements(
    tenantId: string,
    filter: DisbursementFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<DisbursementEntity>> {
    let items = Array.from(this.disbursements.values()).filter(
      (entity) => entity.tenantId === tenantId,
    );

    if (filter.applicationId) {
      items = items.filter((e) => e.applicationId === filter.applicationId);
    }
    if (filter.paymentStatus) {
      items = items.filter((e) => e.paymentStatus === filter.paymentStatus);
    }
    if (filter.scheduledDateFrom) {
      items = items.filter((e) => e.scheduledDate >= filter.scheduledDateFrom!);
    }
    if (filter.scheduledDateTo) {
      items = items.filter((e) => e.scheduledDate <= filter.scheduledDateTo!);
    }

    const sortBy = pagination.sortBy ?? 'scheduledDate';
    const sortOrder = pagination.sortOrder ?? 'asc';
    items.sort((a, b) => {
      const aVal = String(a[sortBy as keyof DisbursementEntity] ?? '');
      const bVal = String(b[sortBy as keyof DisbursementEntity] ?? '');
      const cmp = aVal.localeCompare(bVal);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    const totalItems = items.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize) || 1;
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = items.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: { page: pagination.page, pageSize: pagination.pageSize, totalItems, totalPages },
    };
  }

  async listDisbursementsByApplication(
    applicationId: string,
    tenantId: string,
  ): Promise<DisbursementEntity[]> {
    return Array.from(this.disbursements.values()).filter(
      (e) => e.applicationId === applicationId && e.tenantId === tenantId,
    );
  }

  // ─── Compliance Operations ───────────────────────────────────────────────

  async createComplianceRecord(
    data: Omit<ComplianceRecordEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<ComplianceRecordEntity> {
    const now = new Date();
    const entity: ComplianceRecordEntity = {
      ...data,
      createdAt: now,
      updatedAt: now,
    };
    this.complianceRecords.set(entity.id, entity);
    return entity;
  }

  async listComplianceRecords(
    applicationId: string,
    tenantId: string,
  ): Promise<ComplianceRecordEntity[]> {
    return Array.from(this.complianceRecords.values()).filter(
      (e) => e.applicationId === applicationId && e.tenantId === tenantId,
    );
  }

  // ─── Report Operations ───────────────────────────────────────────────────

  async getUtilizationReport(
    tenantId: string,
    filter: UtilizationReportFilter,
  ): Promise<UtilizationReportData> {
    const groupBy = filter.groupBy ?? 'program';
    const totalPrograms = Array.from(this.programs.values()).filter(
      (p) => p.tenantId === tenantId,
    ).length;
    const matches = (a: ScholarshipApplicationEntity) =>
      a.tenantId === tenantId &&
      (!filter.programId || a.programId === filter.programId) &&
      (!filter.areaId || a.areaId === filter.areaId) &&
      (!filter.gender || a.gender === filter.gender) &&
      (!filter.institutionId || a.institutionId === filter.institutionId);
    const keyFor = (a: ScholarshipApplicationEntity): string => {
      switch (groupBy) {
        case 'area':
          return a.areaId ?? 'unknown';
        case 'gender':
          return a.gender ?? 'unknown';
        case 'institution':
          return a.institutionId;
        default:
          return a.programId;
      }
    };
    const apps = new Map<string, UtilizationAppAggregate>();
    for (const a of this.applications.values()) {
      if (!matches(a)) continue;
      if (!inUtilizationRange(a.submittedAt.toISOString(), filter)) continue;
      const k = keyFor(a);
      const g = apps.get(k) ?? { groupValue: k, applicationCount: 0, approvedCount: 0 };
      g.applicationCount++;
      if (a.status === 'approved') g.approvedCount++;
      apps.set(k, g);
    }
    const disb = new Map<string, UtilizationDisbursementAggregate>();
    for (const d of this.disbursements.values()) {
      if (d.tenantId !== tenantId || d.paymentStatus !== 'paid') continue;
      if (!inUtilizationRange(d.paidDate ?? d.scheduledDate, filter)) continue;
      const a = this.applications.get(d.applicationId);
      if (!a || a.status !== 'approved' || !matches(a)) continue;
      const program = this.programs.get(a.programId);
      const currency = program?.currency ?? DEFAULT_CURRENCY;
      const k = `${keyFor(a)}\u0000${currency}`;
      const g = disb.get(k) ?? {
        groupValue: keyFor(a),
        currency,
        disbursedCount: 0,
        amountCents: 0,
      };
      g.disbursedCount++;
      g.amountCents += d.amountCents;
      disb.set(k, g);
    }
    return buildUtilizationReport(groupBy, totalPrograms, [...apps.values()], [...disb.values()]);
  }

  // ─── Test Helpers ────────────────────────────────────────────────────────

  clear(): void {
    this.programs.clear();
    this.applications.clear();
    this.disbursements.clear();
    this.complianceRecords.clear();
  }
}
