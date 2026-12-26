/**
 * Cached Scholarship Repository Decorator
 *
 * Wraps any ScholarshipRepository implementation with a Redis-backed cache layer.
 * Uses read-through caching for getProgramById (findProgramById) queries.
 * Invalidates on program update and delete operations.
 * If no CacheClient is provided, all operations pass through to the delegate.
 */
import type { CacheClient } from '@proctira/cache';
import { tenantKey, reviveDates } from '@proctira/cache';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import type { ScholarshipAuditFactory } from './scholarship-audit.js';
import type { ScholarshipTxClient } from './scholarship-fee-outbox.js';
import type {
  ScholarshipRepository,
  ScholarshipProgramEntity,
  ScholarshipApplicationEntity,
  DisbursementEntity,
  ComplianceRecordEntity,
  ProgramFilter,
  ApplicationFilter,
  DisbursementFilter,
  UtilizationReportFilter,
  UtilizationReportData,
  ApproveApplicationCommand,
  ApproveApplicationOutcome,
} from './scholarship-repository.js';

/** TTL for scholarship program entity cache (5 minutes) */
const PROGRAM_TTL_SECONDS = 300;

export class CachedScholarshipRepository implements ScholarshipRepository {
  constructor(
    private readonly delegate: ScholarshipRepository,
    private readonly cache?: CacheClient,
  ) {}

  // ─── Program operations ────────────────────────────────────────────────────

  async createProgram(
    data: Omit<ScholarshipProgramEntity, 'createdAt' | 'updatedAt'>,
    audit?: ScholarshipAuditFactory<ScholarshipProgramEntity>,
  ): Promise<ScholarshipProgramEntity> {
    return this.delegate.createProgram(data, audit);
  }

  async updateProgram(
    id: string,
    tenantId: string,
    data: Partial<ScholarshipProgramEntity>,
    audit?: ScholarshipAuditFactory<ScholarshipProgramEntity>,
  ): Promise<ScholarshipProgramEntity | null> {
    const result = await this.delegate.updateProgram(id, tenantId, data, audit);
    if (result && this.cache) {
      const key = tenantKey(tenantId, 'scholarship-program', id);
      await this.cache.del(key);
    }
    return result;
  }

  async findProgramById(id: string, tenantId: string): Promise<ScholarshipProgramEntity | null> {
    if (!this.cache) {
      return this.delegate.findProgramById(id, tenantId);
    }

    const key = tenantKey(tenantId, 'scholarship-program', id);
    const cached = await this.cache.getOrSet(
      key,
      () => this.delegate.findProgramById(id, tenantId),
      PROGRAM_TTL_SECONDS,
    );
    return reviveDates(cached);
  }

  async listPrograms(
    tenantId: string,
    filter: ProgramFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipProgramEntity>> {
    return this.delegate.listPrograms(tenantId, filter, pagination);
  }

  async deleteProgram(
    id: string,
    tenantId: string,
    audit?: ScholarshipAuditFactory<{ id: string }>,
  ): Promise<boolean> {
    const result = await this.delegate.deleteProgram(id, tenantId, audit);
    if (result && this.cache) {
      const key = tenantKey(tenantId, 'scholarship-program', id);
      await this.cache.del(key);
    }
    return result;
  }

  // ─── Application operations ────────────────────────────────────────────────

  async createApplication(
    data: Omit<ScholarshipApplicationEntity, 'createdAt' | 'updatedAt'>,
    audit?: ScholarshipAuditFactory<ScholarshipApplicationEntity>,
  ): Promise<ScholarshipApplicationEntity> {
    return this.delegate.createApplication(data, audit);
  }

  async updateApplication(
    id: string,
    tenantId: string,
    data: Partial<ScholarshipApplicationEntity>,
    audit?: ScholarshipAuditFactory<ScholarshipApplicationEntity>,
  ): Promise<ScholarshipApplicationEntity | null> {
    return this.delegate.updateApplication(id, tenantId, data, audit);
  }

  async findApplicationById(
    id: string,
    tenantId: string,
  ): Promise<ScholarshipApplicationEntity | null> {
    return this.delegate.findApplicationById(id, tenantId);
  }

  async listApplications(
    tenantId: string,
    filter: ApplicationFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipApplicationEntity>> {
    return this.delegate.listApplications(tenantId, filter, pagination);
  }

  async approveApplicationAtomic(
    id: string,
    tenantId: string,
    command: ApproveApplicationCommand,
    audit?: ScholarshipAuditFactory<ScholarshipApplicationEntity>,
  ): Promise<ApproveApplicationOutcome> {
    const outcome = await this.delegate.approveApplicationAtomic(id, tenantId, command, audit);
    // PRC-H083: used_slots changed — never serve a stale slot count afterwards.
    if (outcome.kind === 'approved' && this.cache) {
      await this.cache.del(tenantKey(tenantId, 'scholarship-program', outcome.program.id));
    }
    return outcome;
  }
  async countApplicationsByProgram(programId: string, tenantId: string): Promise<number> {
    return this.delegate.countApplicationsByProgram(programId, tenantId);
  }

  async findApplicationByApplicantAndProgram(
    applicantId: string,
    programId: string,
    tenantId: string,
  ): Promise<ScholarshipApplicationEntity | null> {
    return this.delegate.findApplicationByApplicantAndProgram(applicantId, programId, tenantId);
  }

  // ─── Disbursement operations ───────────────────────────────────────────────

  async createDisbursement(
    data: Omit<DisbursementEntity, 'createdAt' | 'updatedAt'>,
    audit?: ScholarshipAuditFactory<DisbursementEntity>,
  ): Promise<DisbursementEntity> {
    return this.delegate.createDisbursement(data, audit);
  }

  async updateDisbursement(
    id: string,
    tenantId: string,
    data: Partial<DisbursementEntity>,
    inTx?: (tx: ScholarshipTxClient) => Promise<void>,
    audit?: ScholarshipAuditFactory<DisbursementEntity>,
  ): Promise<DisbursementEntity | null> {
    return this.delegate.updateDisbursement(id, tenantId, data, inTx, audit);
  }

  async findDisbursementById(id: string, tenantId: string): Promise<DisbursementEntity | null> {
    return this.delegate.findDisbursementById(id, tenantId);
  }

  async listDisbursements(
    tenantId: string,
    filter: DisbursementFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<DisbursementEntity>> {
    return this.delegate.listDisbursements(tenantId, filter, pagination);
  }

  async listDisbursementsByApplication(
    applicationId: string,
    tenantId: string,
  ): Promise<DisbursementEntity[]> {
    return this.delegate.listDisbursementsByApplication(applicationId, tenantId);
  }

  // ─── Compliance operations ─────────────────────────────────────────────────

  async createComplianceRecord(
    data: Omit<ComplianceRecordEntity, 'createdAt' | 'updatedAt'>,
    audit?: ScholarshipAuditFactory<ComplianceRecordEntity>,
  ): Promise<ComplianceRecordEntity> {
    return this.delegate.createComplianceRecord(data, audit);
  }

  async listComplianceRecords(
    applicationId: string,
    tenantId: string,
  ): Promise<ComplianceRecordEntity[]> {
    return this.delegate.listComplianceRecords(applicationId, tenantId);
  }

  // ─── Report operations ─────────────────────────────────────────────────────

  async getUtilizationReport(
    tenantId: string,
    filter: UtilizationReportFilter,
  ): Promise<UtilizationReportData> {
    return this.delegate.getUtilizationReport(tenantId, filter);
  }
}
