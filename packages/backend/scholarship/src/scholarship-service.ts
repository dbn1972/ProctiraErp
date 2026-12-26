/**
 * Scholarship Service
 *
 * Business logic for scholarship program management, application processing,
 * disbursement tracking, compliance monitoring, and utilization reporting.
 *
 * Requirements:
 * - 11.1: Define scholarship programs with eligibility criteria, application periods, and available slots
 * - 11.2: Accept and track applications with required documents, academic records, and financial information
 * - 11.3: Route applications through configurable approval Workflow_Engine
 * - 11.4: Track disbursement schedules, payment status, and recipient compliance
 * - 11.5: Generate reports on scholarship utilization by program, area, gender, and institution
 */
import {
  AppError,
  ErrorCode,
  ConflictError,
  NotFoundError,
  BusinessRuleError,
  ValidationError,
  majorUnitsToCents,
  majorUnitsNumberFromCents,
  assertMajorMatchesCents,
  DEFAULT_CURRENCY,
  assertIso4217Code,
} from '@proctira/common';
import type { PaginationOptions, PaginatedResult, FieldError } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import { evaluateEligibility } from './eligibility.js';
import { assertGpaScale, assertGpaWithinProgramScale } from './gpa-scale.js';
import type {
  CreateScholarshipProgramInput,
  UpdateScholarshipProgramInput,
  CreateApplicationInput,
  CreateDisbursementInput,
  UpdateDisbursementInput,
  RecipientComplianceInput,
  UtilizationReportQuery,
  FinancialInfo,
  EligibilityCriteria,
} from './schemas.js';
import {
  auditApplication,
  auditCompliance,
  auditDisbursement,
  auditProgram,
  scholarshipAuditFactory,
  type ScholarshipAuditActor,
} from './scholarship-audit.js';
import {
  outboxBackoffMs,
  type ScholarshipFeeOutbox,
  type ScholarshipFeeOutboxEvent,
  type ScholarshipFeeOutboxRow,
} from './scholarship-fee-outbox.js';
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
  ApplicationStatus,
  DisbursementFrequency,
  PaymentStatus,
} from './scholarship-repository.js';
import { ProgramCodeConflictError } from './scholarship-repository.js';

/** PRC-M482: programme codes are stored upper-case; blank means "no code". */
function normalizeProgramCode(code: string | undefined): string | null {
  const trimmed = code?.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

/** PRC-M482: a duplicate code within the tenant is a 409, not a 500. */
async function withProgramCodeConflict<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ProgramCodeConflictError) throw new ConflictError(error.message);
    throw error;
  }
}

/** Evaluator ids are stored in a uuid column; non-UUID subjects are recorded as null. */
const EVALUATOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * PRC-H085: allowed disbursement payment-status transitions.
 * `cancelled` is terminal. `paid` may only move to `cancelled` (the explicit
 * reversal that un-nets the fee invoice); it can never go back to
 * scheduled/processing/failed.
 */
export const DISBURSEMENT_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  scheduled: ['processing', 'paid', 'cancelled'],
  processing: ['paid', 'failed', 'cancelled'],
  failed: ['scheduled', 'cancelled'],
  paid: ['cancelled'],
  cancelled: [],
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** PRC-H085: max instalments of `amountPerRecipient` per award, by frequency. */
export const INSTALMENTS_PER_FREQUENCY: Readonly<Record<DisbursementFrequency, number>> = {
  one_time: 1,
  annual: 1,
  semester: 2,
  quarterly: 4,
  monthly: 12,
};

/** PRC-M540 (DR49): allowed programme status moves. A closed programme is never reopened. */
export const PROGRAM_STATUS_TRANSITIONS: Readonly<
  Record<ScholarshipProgramEntity['status'], readonly ScholarshipProgramEntity['status'][]>
> = {
  draft: ['open', 'archived'],
  open: ['closed'],
  closed: ['archived'],
  archived: [],
};

/**
 * Interface for Workflow Engine integration.
 * Requirement 11.3: Route applications through configurable approval workflow.
 */
export interface WorkflowEngineClient {
  /**
   * Create a workflow instance for a scholarship application.
   * Returns the workflow instance ID.
   */
  createInstance(
    tenantId: string,
    workflowId: string,
    entityType: string,
    entityId: string,
  ): Promise<string>;
}

/**
 * Reviewer context attached to an approve / reject decision (G-911).
 */
export interface ApplicationDecision {
  /** JWT `sub` of the deciding user; null / omitted for system decisions. */
  reviewerId?: string | null;
  /** Free-text note for the school coordinator (trimmed; blank → null). */
  notes?: string | null;
  /** Approve only: queue the first instalment for today at the program amount. */
  scheduleFirstDisbursement?: boolean;
}

function normaliseNotes(notes: string | null | undefined): string | null {
  const trimmed = notes?.trim();
  return trimmed ? trimmed : null;
}

/** Resolve major + optional cents into reconciled pair (W1-DATA-09). */
function resolveMoneyPair(
  major: number,
  centsHint: number | undefined,
  field: string,
): { amount: number; amountCents: number } {
  const amountCents = centsHint !== undefined ? centsHint : majorUnitsToCents(major);
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new BusinessRuleError(`${field} cents must be a non-negative integer`);
  }
  assertMajorMatchesCents(major, amountCents);
  return { amount: majorUnitsNumberFromCents(amountCents), amountCents };
}

/** Reject non-cent-representable money nested in application / eligibility JSON. */
function assertCentRepresentableMoney(
  financialInfo: FinancialInfo,
  eligibility?: EligibilityCriteria,
): void {
  if (financialInfo.familyIncome !== undefined) {
    majorUnitsToCents(financialInfo.familyIncome);
  }
  for (const other of financialInfo.otherScholarships ?? []) {
    majorUnitsToCents(other.amount);
  }
  if (eligibility?.maxFamilyIncome !== undefined) {
    majorUnitsToCents(eligibility.maxFamilyIncome);
  }
}

/**
 * Options for the ScholarshipService.
 */
export interface ScholarshipServiceOptions {
  /** Default workflow ID for scholarship application approval */
  defaultWorkflowId?: string;
  /**
   * G-1 / W2-FIN-08: when a disbursement becomes `paid`, net integer cents onto student fees.
   * amountCents is reconciled from major units via majorUnitsToCents (no float Math.round).
   */
  onDisbursementPaid?: (input: {
    tenantId: string;
    disbursementId: string;
    applicationId: string;
    applicantId: string;
    amount: number;
    amountCents: number;
    currency: string;
  }) => Promise<void>;
  /**
   * W2-FIN-08: when a paid disbursement is cancelled/failed, reverse the fee netting.
   */
  onDisbursementReversed?: (input: {
    tenantId: string;
    disbursementId: string;
    applicationId: string;
    applicantId: string;
    amountCents: number;
    currency: string;
  }) => Promise<void>;
  /**
   * PRC-H084: transactional outbox for the fee hooks. When provided and
   * `isAvailable()`, the status write and an outbox row commit together and
   * the hook is dispatched from the outbox (retried by `drainFeeOutbox`).
   * When absent / table missing, the legacy hook-with-compensation path runs.
   */
  feeOutbox?: ScholarshipFeeOutbox;
  /** Attempts before an outbox row is dead-lettered (`failed`). Default 8. */
  feeOutboxMaxAttempts?: number;
  /**
   * PRC-M348: the applicant's date of birth (YYYY-MM-DD) from the student record, for
   * `eligibility.maxAge`. Without it a programme with maxAge refuses every applicant.
   */
  applicantDateOfBirth?: (tenantId: string, studentId: string) => Promise<string | null>;
  /**
   * PRC-M349 (topic 12): the tenant's IANA timezone, so "today" for application windows and
   * approval-scheduled disbursements is the school's calendar day. Default 'UTC' (unchanged).
   */
  timeZone?: string | ((tenantId: string) => string | Promise<string>);
  /** Injectable clock (tests). */
  now?: () => Date;
}

/** Calendar date (YYYY-MM-DD) of `instant` in an IANA timezone. */
export function scholarshipCalendarDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export interface FeeOutboxDrainResult {
  processed: number;
  done: number;
  retried: number;
  failed: number;
}

/**
 * Service handling scholarship business logic.
 */
export class ScholarshipService {
  private readonly defaultWorkflowId: string;
  private readonly onDisbursementPaid?: ScholarshipServiceOptions['onDisbursementPaid'];
  private readonly onDisbursementReversed?: ScholarshipServiceOptions['onDisbursementReversed'];
  private readonly feeOutbox?: ScholarshipFeeOutbox;
  private readonly feeOutboxMaxAttempts: number;
  private readonly applicantDateOfBirth?: ScholarshipServiceOptions['applicantDateOfBirth'];
  /** Tenants with outbox rows awaiting retry (in-process hint for the drain worker). */
  private readonly feeOutboxRetryTenants = new Set<string>();

  constructor(
    private readonly repository: ScholarshipRepository,
    private readonly workflowEngine?: WorkflowEngineClient,
    options?: ScholarshipServiceOptions,
  ) {
    this.defaultWorkflowId = options?.defaultWorkflowId ?? 'scholarship_approval';
    this.onDisbursementPaid = options?.onDisbursementPaid;
    this.onDisbursementReversed = options?.onDisbursementReversed;
    this.feeOutbox = options?.feeOutbox;
    this.feeOutboxMaxAttempts = Math.max(1, options?.feeOutboxMaxAttempts ?? 8);
    this.timeZone = options?.timeZone ?? 'UTC';
    this.now = options?.now ?? (() => new Date());
    this.applicantDateOfBirth = options?.applicantDateOfBirth;
  }

  /** PRC-M348: refuse an application that does not meet the programme's eligibility criteria. */
  private async assertEligible(
    tenantId: string,
    program: ScholarshipProgramEntity,
    application: Pick<
      ScholarshipApplicationEntity,
      'applicantId' | 'institutionId' | 'academicRecords' | 'financialInfo'
    > & { areaId?: string | null; gender?: string | null },
  ): Promise<void> {
    const criteria = program.eligibility ?? {};
    const dateOfBirth =
      criteria.maxAge !== undefined && this.applicantDateOfBirth
        ? await this.applicantDateOfBirth(tenantId, application.applicantId)
        : null;
    const failures = evaluateEligibility(criteria, {
      academicRecords: application.academicRecords,
      financialInfo: application.financialInfo,
      institutionId: application.institutionId,
      areaId: application.areaId ?? null,
      gender: application.gender ?? null,
      dateOfBirth,
      today: await this.tenantToday(tenantId),
    });
    if (failures.length === 0) return;
    throw new BusinessRuleError(
      `Applicant is not eligible for this scholarship programme: ${failures
        .map((f) => `${f.field} (${f.message})`)
        .join('; ')}`,
    );
  }

  private readonly timeZone: NonNullable<ScholarshipServiceOptions['timeZone']>;
  private readonly now: () => Date;

  /** PRC-M349: the tenant's calendar date today. */
  private async tenantToday(tenantId: string): Promise<string> {
    const zone =
      typeof this.timeZone === 'function' ? await this.timeZone(tenantId) : this.timeZone;
    return scholarshipCalendarDate(this.now(), zone);
  }

  // ─── Program Operations ──────────────────────────────────────────────────

  /**
   * Create a new scholarship program.
   * Requirement 11.1: Define scholarship programs with eligibility criteria, application periods, and available slots.
   *
   * @throws ValidationError if application dates are invalid
   */
  async createProgram(
    tenantId: string,
    input: CreateScholarshipProgramInput,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipProgramEntity> {
    // Validate date range
    if (input.applicationStartDate >= input.applicationEndDate) {
      throw new ValidationError('Application start date must be before end date', [
        {
          field: 'applicationEndDate',
          rule: 'dateRange',
          message: 'End date must be after start date',
        },
      ]);
    }

    const money = resolveMoneyPair(
      input.amountPerRecipient,
      input.amountPerRecipientCents,
      'amountPerRecipient',
    );
    assertCentRepresentableMoney({}, input.eligibility);
    assertGpaScale(input.eligibility);

    const program: Omit<ScholarshipProgramEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      code: normalizeProgramCode(input.code),
      description: input.description ?? null,
      applicationStartDate: input.applicationStartDate,
      applicationEndDate: input.applicationEndDate,
      totalSlots: input.totalSlots,
      usedSlots: 0,
      amountPerRecipient: money.amount,
      amountPerRecipientCents: money.amountCents,
      // PRC-M349 / PRC-M197 / Decision D1: default INR, validate an explicit ISO-4217 code.
      currency: input.currency ? assertIso4217Code(input.currency) : DEFAULT_CURRENCY,
      disbursementFrequency: (input.disbursementFrequency as DisbursementFrequency) ?? 'one_time',
      eligibility: input.eligibility,
      status: 'draft',
      academicPeriodId: input.academicPeriodId ?? null,
      fundingSourceId: input.fundingSourceId ?? null,
    };

    return withProgramCodeConflict(() =>
      this.repository.createProgram(
        program,
        scholarshipAuditFactory(auditActor, {
          action: 'program.create',
          entityType: 'scholarship_program',
          operation: 'CREATE',
          project: auditProgram,
        }),
      ),
    );
  }

  /**
   * Update an existing scholarship program.
   *
   * @throws NotFoundError if program not found
   * @throws BusinessRuleError if program is archived
   * @throws ValidationError if date range is invalid
   */
  async updateProgram(
    tenantId: string,
    id: string,
    input: UpdateScholarshipProgramInput,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipProgramEntity> {
    const existing = await this.repository.findProgramById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Scholarship program with id '${id}' not found`);
    }

    if (existing.status === 'archived') {
      throw new BusinessRuleError('Cannot update an archived scholarship program');
    }

    // Validate date range if dates are being changed
    const startDate = input.applicationStartDate ?? existing.applicationStartDate;
    const endDate = input.applicationEndDate ?? existing.applicationEndDate;
    if (startDate >= endDate) {
      throw new ValidationError('Application start date must be before end date', [
        {
          field: 'applicationEndDate',
          rule: 'dateRange',
          message: 'End date must be after start date',
        },
      ]);
    }

    const updateData: Partial<ScholarshipProgramEntity> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.code !== undefined) updateData.code = normalizeProgramCode(input.code);
    if (input.description !== undefined) updateData.description = input.description;
    if (input.applicationStartDate !== undefined)
      updateData.applicationStartDate = input.applicationStartDate;
    if (input.applicationEndDate !== undefined)
      updateData.applicationEndDate = input.applicationEndDate;
    if (input.totalSlots !== undefined) {
      // PRC-M197: the database refuses used_slots > total_slots (db/sql/326).
      if (input.totalSlots < existing.usedSlots) {
        throw new ConflictError(
          `totalSlots cannot be lower than the ${existing.usedSlots} slot(s) already awarded`,
        );
      }
      updateData.totalSlots = input.totalSlots;
    }
    if (input.amountPerRecipient !== undefined || input.amountPerRecipientCents !== undefined) {
      const major = input.amountPerRecipient ?? existing.amountPerRecipient;
      const money = resolveMoneyPair(major, input.amountPerRecipientCents, 'amountPerRecipient');
      updateData.amountPerRecipient = money.amount;
      updateData.amountPerRecipientCents = money.amountCents;
    }
    // PRC-M349 / Decision D1: validate a provided currency before persisting it.
    if (input.currency !== undefined) updateData.currency = assertIso4217Code(input.currency);
    if (input.disbursementFrequency !== undefined)
      updateData.disbursementFrequency =
        input.disbursementFrequency as ScholarshipProgramEntity['disbursementFrequency'];
    if (input.eligibility !== undefined) {
      assertCentRepresentableMoney({}, input.eligibility);
      assertGpaScale(input.eligibility);
      updateData.eligibility = input.eligibility;
    }
    if (input.status !== undefined && input.status !== existing.status) {
      // PRC-M540 (DR49): draft → open → closed, no reopening; archive from draft or closed.
      const next = input.status as ScholarshipProgramEntity['status'];
      if (!PROGRAM_STATUS_TRANSITIONS[existing.status].includes(next)) {
        throw new BusinessRuleError(
          `Cannot move a scholarship program from '${existing.status}' to '${next}'`,
        );
      }
      updateData.status = next;
    }
    if (input.academicPeriodId !== undefined) updateData.academicPeriodId = input.academicPeriodId;
    if (input.fundingSourceId !== undefined) updateData.fundingSourceId = input.fundingSourceId;

    const updated = await withProgramCodeConflict(() =>
      this.repository.updateProgram(
        id,
        tenantId,
        updateData,
        scholarshipAuditFactory(auditActor, {
          action: 'program.update',
          entityType: 'scholarship_program',
          operation: 'UPDATE',
          project: auditProgram,
        }),
      ),
    );
    if (!updated) {
      throw new NotFoundError(`Scholarship program with id '${id}' not found`);
    }

    return updated;
  }

  /**
   * Get a scholarship program by ID.
   *
   * @throws NotFoundError if program not found
   */
  async getProgramById(tenantId: string, id: string): Promise<ScholarshipProgramEntity> {
    const program = await this.repository.findProgramById(id, tenantId);
    if (!program) {
      throw new NotFoundError(`Scholarship program with id '${id}' not found`);
    }
    return program;
  }

  /**
   * List scholarship programs with pagination and filtering.
   */
  async listPrograms(
    tenantId: string,
    filter: ProgramFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipProgramEntity>> {
    return this.repository.listPrograms(tenantId, filter, pagination);
  }

  /**
   * Delete a scholarship program.
   *
   * @throws NotFoundError if program not found
   * @throws BusinessRuleError if program has active applications
   */
  async deleteProgram(
    tenantId: string,
    id: string,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<void> {
    const existing = await this.repository.findProgramById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Scholarship program with id '${id}' not found`);
    }

    const applicationCount = await this.repository.countApplicationsByProgram(id, tenantId);
    if (applicationCount > 0) {
      throw new BusinessRuleError(
        'Cannot delete a scholarship program with existing applications. Archive it instead.',
      );
    }

    await this.repository.deleteProgram(
      id,
      tenantId,
      scholarshipAuditFactory<{ id: string }>(auditActor, {
        action: 'program.delete',
        entityType: 'scholarship_program',
        operation: 'DELETE',
        project: () => ({}),
        before: auditProgram(existing),
      }),
    );
  }

  /** PRC-M013: audit for routing an application into the approval workflow. */
  private routeAudit(auditActor: ScholarshipAuditActor | undefined) {
    return scholarshipAuditFactory(auditActor, {
      action: 'application.route',
      entityType: 'scholarship_application',
      operation: 'UPDATE',
      project: auditApplication,
    });
  }

  // ─── Application Operations ──────────────────────────────────────────────

  /**
   * Submit a scholarship application.
   * Requirement 11.2: Accept and track applications with required documents, academic records, and financial information.
   * Requirement 11.3: Route applications through configurable approval Workflow_Engine.
   *
   * @throws NotFoundError if program not found
   * @throws BusinessRuleError if program is not accepting applications
   * @throws BusinessRuleError if no slots available
   * @throws ConflictError if applicant already applied to this program
   * @throws ValidationError if required documents are missing
   */
  async submitApplication(
    tenantId: string,
    input: CreateApplicationInput,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipApplicationEntity> {
    // Validate program exists and is open
    const program = await this.repository.findProgramById(input.programId, tenantId);
    if (!program) {
      throw new NotFoundError(`Scholarship program with id '${input.programId}' not found`);
    }

    if (program.status !== 'open') {
      throw new BusinessRuleError('Scholarship program is not currently accepting applications');
    }

    // Check application period
    const today = await this.tenantToday(tenantId);
    if (today < program.applicationStartDate || today > program.applicationEndDate) {
      throw new BusinessRuleError('Application period is not currently active');
    }

    // Check available slots
    if (program.usedSlots >= program.totalSlots) {
      throw new BusinessRuleError('No available slots remaining for this scholarship program');
    }

    // Check for duplicate application
    const existingApp = await this.repository.findApplicationByApplicantAndProgram(
      input.applicantId,
      input.programId,
      tenantId,
    );
    if (existingApp) {
      throw new ConflictError('Applicant has already submitted an application for this program');
    }

    if (!input.asDraft) {
      this.assertRequiredDocuments(
        program,
        input.documents.map((d) => d.documentType),
      );
    }

    assertCentRepresentableMoney(input.financialInfo);
    assertGpaWithinProgramScale(program, input.academicRecords);
    // PRC-M348: drafts are checked when they are submitted (finalizeDraft).
    if (!input.asDraft) await this.assertEligible(tenantId, program, input);

    // Create application
    const application: Omit<ScholarshipApplicationEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      programId: input.programId,
      applicantId: input.applicantId,
      institutionId: input.institutionId,
      status: input.asDraft ? 'draft' : 'submitted',
      academicRecords: input.academicRecords,
      financialInfo: input.financialInfo,
      documents: input.documents,
      personalStatement: input.personalStatement ?? null,
      areaId: input.areaId ?? null,
      gender: input.gender ?? null,
      workflowInstanceId: null,
      submittedAt: new Date(),
      reviewedAt: null,
      reviewerId: null,
      reviewNotes: null,
    };

    const created = await this.repository.createApplication(
      application,
      scholarshipAuditFactory(auditActor, {
        action: input.asDraft ? 'application.draft' : 'application.submit',
        entityType: 'scholarship_application',
        operation: 'CREATE',
        project: auditApplication,
      }),
    );

    // Drafts stay out of the approval workflow until POST …/applications/:id/submit.
    if (!input.asDraft && this.workflowEngine) {
      try {
        const workflowInstanceId = await this.workflowEngine.createInstance(
          tenantId,
          this.defaultWorkflowId,
          'scholarship_application',
          created.id,
        );
        await this.repository.updateApplication(
          created.id,
          tenantId,
          { workflowInstanceId, status: 'under_review' },
          this.routeAudit(auditActor),
        );
        created.workflowInstanceId = workflowInstanceId;
        created.status = 'under_review';
      } catch {
        // If workflow creation fails, application remains in 'submitted' status
        // It can be manually routed later
      }
    }

    return created;
  }

  /**
   * Move a draft to submitted once every scheme-required document is on file.
   * Uploaded file types (not rejected, not deleted) count. Legacy JSON
   * `documents` entries still count so older clients keep working.
   */
  async finalizeDraft(
    tenantId: string,
    id: string,
    uploadedTypes: string[],
    uploadedDocuments: CreateApplicationInput['documents'] = [],
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipApplicationEntity> {
    const application = await this.repository.findApplicationById(id, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${id}' not found`);
    }
    if (application.status !== 'draft') {
      throw new BusinessRuleError(
        `Cannot submit application in '${application.status}' status. Save a draft, upload the required documents, then submit.`,
      );
    }
    const program = await this.repository.findProgramById(application.programId, tenantId);
    if (!program) {
      throw new NotFoundError(`Scholarship program with id '${application.programId}' not found`);
    }
    if (program.status !== 'open') {
      throw new BusinessRuleError('Scholarship program is not currently accepting applications');
    }
    const today = await this.tenantToday(tenantId);
    if (today < program.applicationStartDate || today > program.applicationEndDate) {
      throw new BusinessRuleError('Application period is not currently active');
    }
    if (program.usedSlots >= program.totalSlots) {
      throw new BusinessRuleError('No available slots remaining for this scholarship program');
    }

    // PRC-M347: required-document satisfaction must be driven by actually
    // uploaded (and not-REJECTED) files — `uploadedTypes` — NOT by the
    // client-declared JSON `application.documents`, which carry an arbitrary
    // `fileUrl` string and need no real file. Counting the JSON documents let a
    // caller satisfy the control with no uploaded/verified file at all.
    this.assertRequiredDocuments(program, uploadedTypes);
    await this.assertEligible(tenantId, program, application);

    const mergedDocuments = [...application.documents];
    for (const doc of uploadedDocuments) {
      if (
        !mergedDocuments.some(
          (existing) =>
            existing.fileName === doc.fileName && existing.documentType === doc.documentType,
        )
      ) {
        mergedDocuments.push(doc);
      }
    }

    const updated = await this.repository.updateApplication(
      id,
      tenantId,
      { status: 'submitted', documents: mergedDocuments, submittedAt: new Date() },
      scholarshipAuditFactory(auditActor, {
        action: 'application.submit',
        entityType: 'scholarship_application',
        operation: 'UPDATE',
        project: auditApplication,
      }),
    );
    if (!updated) {
      throw new NotFoundError(`Scholarship application with id '${id}' not found`);
    }

    if (this.workflowEngine) {
      try {
        const workflowInstanceId = await this.workflowEngine.createInstance(
          tenantId,
          this.defaultWorkflowId,
          'scholarship_application',
          updated.id,
        );
        await this.repository.updateApplication(
          updated.id,
          tenantId,
          { workflowInstanceId, status: 'under_review' },
          this.routeAudit(auditActor),
        );
        updated.workflowInstanceId = workflowInstanceId;
        updated.status = 'under_review';
      } catch {
        // Application remains submitted when workflow routing is unavailable.
      }
    }
    return updated;
  }

  private assertRequiredDocuments(
    program: { eligibility: { requiredDocuments?: string[] } },
    submittedTypes: string[],
  ): void {
    const required = program.eligibility.requiredDocuments ?? [];
    if (required.length === 0) return;
    const submitted = new Set(submittedTypes);
    const missingDocs = required.filter((docType) => !submitted.has(docType));
    if (missingDocs.length === 0) return;
    const errors: FieldError[] = missingDocs.map((docType) => ({
      field: 'documents',
      rule: 'required',
      message: `Required document '${docType}' is missing. Upload it before submitting.`,
    }));
    throw new ValidationError(
      `Missing required documents: ${missingDocs.join(', ')}. Upload each file before submitting.`,
      errors,
    );
  }

  /**
   * Get an application by ID.
   *
   * @throws NotFoundError if application not found
   */
  async getApplicationById(tenantId: string, id: string): Promise<ScholarshipApplicationEntity> {
    const application = await this.repository.findApplicationById(id, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${id}' not found`);
    }
    return application;
  }

  /**
   * List applications with pagination and filtering.
   */
  async listApplications(
    tenantId: string,
    filter: ApplicationFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<ScholarshipApplicationEntity>> {
    return this.repository.listApplications(tenantId, filter, pagination);
  }

  /**
   * Approve an application.
   *
   * With `scheduleFirstDisbursement` the first instalment (program amount per
   * recipient, due today) is queued in the same call so the approval → payout
   * chain is one decision rather than two screens (G-911).
   *
   * @throws NotFoundError if application not found
   * @throws BusinessRuleError if application is not in a reviewable state
   * @throws BusinessRuleError if no slots available
   */
  async approveApplication(
    tenantId: string,
    id: string,
    decision: ApplicationDecision = {},
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipApplicationEntity> {
    const application = await this.repository.findApplicationById(id, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${id}' not found`);
    }

    if (application.status !== 'submitted' && application.status !== 'under_review') {
      throw new BusinessRuleError(
        `Cannot approve application in '${application.status}' status. Must be 'submitted' or 'under_review'.`,
      );
    }

    // PRC-M348: re-check eligibility against the programme's current criteria.
    const program = await this.repository.findProgramById(application.programId, tenantId);
    if (!program) {
      throw new NotFoundError(`Scholarship program with id '${application.programId}' not found`);
    }
    await this.assertEligible(tenantId, program, application);

    // PRC-H083: status guard, slot claim, status flip and first instalment are
    // one atomic repository unit — the reads above are only for friendly errors.
    const outcome = await this.repository.approveApplicationAtomic(
      id,
      tenantId,
      {
        reviewedAt: new Date(),
        reviewerId: decision.reviewerId ?? null,
        reviewNotes: normaliseNotes(decision.notes),
        firstDisbursement: decision.scheduleFirstDisbursement
          ? {
              id: uuidv4(),
              scheduledDate: await this.tenantToday(tenantId),
              notes: 'Scheduled on approval',
            }
          : null,
      },
      scholarshipAuditFactory(auditActor, {
        action: 'application.approve',
        entityType: 'scholarship_application',
        operation: 'UPDATE',
        project: auditApplication,
      }),
    );

    switch (outcome.kind) {
      case 'approved':
        if (outcome.disbursement) {
          assertMajorMatchesCents(outcome.disbursement.amount, outcome.disbursement.amountCents);
        }
        return outcome.application;
      case 'application_not_found':
        throw new NotFoundError(`Scholarship application with id '${id}' not found`);
      case 'program_not_found':
        throw new NotFoundError(`Scholarship program with id '${application.programId}' not found`);
      case 'invalid_status':
        // Status was reviewable when read, so another decision won the race.
        throw new ConflictError(
          `Application was already decided (now '${outcome.status}'); refresh and retry.`,
        );
      case 'no_slots':
        throw new BusinessRuleError('No available slots remaining for this scholarship program');
    }
  }

  /**
   * Reject an application.
   *
   * @throws NotFoundError if application not found
   * @throws BusinessRuleError if application is not in a reviewable state
   */
  async rejectApplication(
    tenantId: string,
    id: string,
    decision: ApplicationDecision = {},
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ScholarshipApplicationEntity> {
    const application = await this.repository.findApplicationById(id, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${id}' not found`);
    }

    if (application.status !== 'submitted' && application.status !== 'under_review') {
      throw new BusinessRuleError(
        `Cannot reject application in '${application.status}' status. Must be 'submitted' or 'under_review'.`,
      );
    }

    // PRC-L436 (DR49): a rationale is mandatory when rejecting (optional when approving).
    const reviewNotes = normaliseNotes(decision.notes);
    if (!reviewNotes) {
      throw new ValidationError('A reason is required to reject an application', [
        { field: 'comment', rule: 'required', message: 'Give the reason for the rejection' },
      ]);
    }

    const updated = await this.repository.updateApplication(
      id,
      tenantId,
      {
        status: 'rejected' as ApplicationStatus,
        reviewedAt: new Date(),
        reviewerId: decision.reviewerId ?? null,
        reviewNotes,
      },
      scholarshipAuditFactory(auditActor, {
        action: 'application.reject',
        entityType: 'scholarship_application',
        operation: 'UPDATE',
        project: auditApplication,
      }),
    );

    return updated!;
  }

  // ─── Disbursement Operations ─────────────────────────────────────────────

  /**
   * Create a disbursement record for an approved application.
   * Requirement 11.4: Track disbursement schedules, payment status, and recipient compliance.
   *
   * @throws NotFoundError if application not found
   * @throws BusinessRuleError if application is not approved
   */
  async createDisbursement(
    tenantId: string,
    input: CreateDisbursementInput,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<DisbursementEntity> {
    const application = await this.repository.findApplicationById(input.applicationId, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${input.applicationId}' not found`);
    }

    if (application.status !== 'approved') {
      throw new BusinessRuleError('Disbursements can only be created for approved applications');
    }

    const money = resolveMoneyPair(input.amount, input.amountCents, 'amount');

    // PRC-H085: total non-cancelled disbursements may not exceed the award
    // (amount per recipient × instalments allowed by the programme frequency).
    const program = await this.repository.findProgramById(application.programId, tenantId);
    if (!program) {
      throw new NotFoundError(`Scholarship program with id '${application.programId}' not found`);
    }
    const instalments = INSTALMENTS_PER_FREQUENCY[program.disbursementFrequency] ?? 1;
    const awardCapCents = program.amountPerRecipientCents * instalments;
    const existing = await this.repository.listDisbursementsByApplication(
      input.applicationId,
      tenantId,
    );
    const committedCents = existing
      .filter((d) => d.paymentStatus !== 'cancelled')
      .reduce((sum, d) => sum + d.amountCents, 0);
    if (committedCents + money.amountCents > awardCapCents) {
      throw new BusinessRuleError(
        `Disbursement would exceed the scholarship award: ${committedCents + money.amountCents} cents > cap ${awardCapCents} cents`,
      );
    }

    const disbursement: Omit<DisbursementEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      applicationId: input.applicationId,
      amount: money.amount,
      amountCents: money.amountCents,
      scheduledDate: input.scheduledDate,
      paidDate: null,
      paymentStatus: 'scheduled',
      paymentMethod: (input.paymentMethod as DisbursementEntity['paymentMethod']) ?? null,
      transactionReference: null,
      notes: input.notes ?? null,
    };

    return this.repository.createDisbursement(
      disbursement,
      scholarshipAuditFactory(auditActor, {
        action: 'disbursement.create',
        entityType: 'scholarship_disbursement',
        operation: 'CREATE',
        project: auditDisbursement,
      }),
    );
  }

  /**
   * Update disbursement payment status.
   *
   * @throws NotFoundError if disbursement not found
   */
  async updateDisbursement(
    tenantId: string,
    id: string,
    input: UpdateDisbursementInput,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<DisbursementEntity> {
    const statusAudit = scholarshipAuditFactory(auditActor, {
      action: 'disbursement.update',
      entityType: 'scholarship_disbursement',
      operation: 'UPDATE',
      project: auditDisbursement,
    });
    const existing = await this.repository.findDisbursementById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Disbursement with id '${id}' not found`);
    }

    // PRC-H085: enforce the payment-status state machine.
    const nextStatus = input.paymentStatus as PaymentStatus;
    const allowed = DISBURSEMENT_TRANSITIONS[existing.paymentStatus] ?? [];
    if (!allowed.includes(nextStatus)) {
      throw new ConflictError(
        `Cannot change disbursement status from '${existing.paymentStatus}' to '${nextStatus}'`,
      );
    }
    if (nextStatus === 'paid') {
      const missing: FieldError[] = [];
      if (!input.paidDate) {
        missing.push({ field: 'paidDate', rule: 'required', message: 'Required when paid' });
      }
      if (!input.transactionReference?.trim()) {
        missing.push({
          field: 'transactionReference',
          rule: 'required',
          message: 'Required when paid',
        });
      }
      if (missing.length > 0) {
        throw new ValidationError(
          'paidDate and transactionReference are required to mark a disbursement paid',
          missing,
        );
      }
    }

    const updateData: Partial<DisbursementEntity> = {
      paymentStatus: nextStatus,
    };
    if (input.paidDate !== undefined) updateData.paidDate = input.paidDate;
    if (input.transactionReference !== undefined)
      updateData.transactionReference = input.transactionReference;
    if (input.notes !== undefined) updateData.notes = input.notes;

    // PRC-H084: paid / un-paid transitions are delivered to fees via the outbox
    // (status + outbox row in one transaction) when it is available.
    const outboxEvent: ScholarshipFeeOutboxEvent | null =
      nextStatus === 'paid' && existing.paymentStatus !== 'paid' && this.onDisbursementPaid
        ? 'disbursement.paid'
        : existing.paymentStatus === 'paid' && nextStatus !== 'paid' && this.onDisbursementReversed
          ? 'disbursement.reversed'
          : null;
    if (outboxEvent && this.feeOutbox && (await this.feeOutbox.isAvailable())) {
      const outbox = this.feeOutbox;
      let enqueued: ScholarshipFeeOutboxRow | null = null;
      const updatedTx = await this.repository.updateDisbursement(
        id,
        tenantId,
        updateData,
        async (tx) => {
          enqueued = await outbox.enqueue(tx, {
            tenantId,
            disbursementId: id,
            event: outboxEvent,
          });
        },
        statusAudit,
      );
      if (!updatedTx) {
        throw new NotFoundError(`Disbursement with id '${id}' not found`);
      }
      assertMajorMatchesCents(updatedTx.amount, updatedTx.amountCents);
      // Best-effort immediate delivery; a failure stays pending for the retry worker.
      if (enqueued) await this.dispatchFeeOutboxRowInOrder(enqueued);
      return updatedTx;
    }

    const updated = await this.repository.updateDisbursement(
      id,
      tenantId,
      updateData,
      undefined,
      statusAudit,
    );
    if (!updated) {
      throw new NotFoundError(`Disbursement with id '${id}' not found`);
    }

    assertMajorMatchesCents(updated.amount, updated.amountCents);

    // PRC-H084: fee netting / un-netting hooks run after the status write. If a
    // hook fails, restore the previous status so the caller sees an error and a
    // retry re-fires the (disbursementId-idempotent) hook instead of skipping it.
    try {
      if (
        this.onDisbursementPaid &&
        updated.paymentStatus === 'paid' &&
        existing.paymentStatus !== 'paid'
      ) {
        const application = await this.repository.findApplicationById(
          updated.applicationId,
          tenantId,
        );
        const program = application
          ? await this.repository.findProgramById(application.programId, tenantId)
          : null;
        if (application) {
          await this.onDisbursementPaid({
            tenantId,
            disbursementId: updated.id,
            applicationId: application.id,
            applicantId: application.applicantId,
            amount: updated.amount,
            amountCents: updated.amountCents,
            currency: program?.currency ?? 'INR',
          });
        }
      }

      if (
        this.onDisbursementReversed &&
        existing.paymentStatus === 'paid' &&
        updated.paymentStatus !== 'paid'
      ) {
        const application = await this.repository.findApplicationById(
          updated.applicationId,
          tenantId,
        );
        const program = application
          ? await this.repository.findProgramById(application.programId, tenantId)
          : null;
        if (application) {
          await this.onDisbursementReversed({
            tenantId,
            disbursementId: updated.id,
            applicationId: application.id,
            applicantId: application.applicantId,
            amountCents: updated.amountCents,
            currency: program?.currency ?? 'INR',
          });
        }
      }
    } catch (hookError: unknown) {
      try {
        await this.repository.updateDisbursement(
          id,
          tenantId,
          {
            paymentStatus: existing.paymentStatus,
            paidDate: existing.paidDate,
            transactionReference: existing.transactionReference,
            notes: existing.notes,
          },
          undefined,
          // PRC-M013: the compensating restore is audited as well.
          scholarshipAuditFactory(auditActor, {
            action: 'disbursement.restore',
            entityType: 'scholarship_disbursement',
            operation: 'UPDATE',
            project: auditDisbursement,
          }),
        );
      } catch (compensationError: unknown) {
        throw new AppError(
          `Fee ledger sync failed and disbursement '${id}' could not be restored to '${existing.paymentStatus}': ${errorMessage(compensationError)} (hook: ${errorMessage(hookError)})`,
          ErrorCode.INTERNAL_ERROR,
          500,
        );
      }
      throw new AppError(
        `Fee ledger sync failed; disbursement status left at '${existing.paymentStatus}'. Retry the update. (${errorMessage(hookError)})`,
        ErrorCode.SERVICE_UNAVAILABLE,
        503,
      );
    }

    return updated;
  }

  /**
   * PRC-H084 immediate delivery that preserves per-disbursement ordering: when an
   * older row for the same disbursement is still open (pending, or dead-lettered
   * `failed`), the new row is left pending for the drain instead of overtaking it.
   * Never throws; a failed ordering lookup also defers to the drain.
   */
  private async dispatchFeeOutboxRowInOrder(
    row: ScholarshipFeeOutboxRow,
  ): Promise<'done' | 'retry' | 'failed' | 'deferred'> {
    const outbox = this.feeOutbox;
    if (!outbox) return 'retry';
    let olderOpen: boolean;
    try {
      olderOpen = (await outbox.listOpenForDisbursement(row.tenantId, row.disbursementId)).some(
        (r) => r.id !== row.id,
      );
    } catch {
      olderOpen = true;
    }
    if (olderOpen) {
      this.feeOutboxRetryTenants.add(row.tenantId);
      return 'deferred';
    }
    return this.dispatchFeeOutboxRow(row);
  }

  /**
   * PRC-H084: deliver one outbox row to the fee hook. Never throws: success marks
   * the row done; failure records the attempt with backoff, dead-lettering after
   * `feeOutboxMaxAttempts`. Hooks are disbursementId-idempotent, so a replay of
   * an already-applied row nets once.
   *
   * The row's event is checked against the disbursement's CURRENT status: a
   * `disbursement.paid` row for a disbursement that is no longer `paid` (e.g.
   * cancelled while the paid row was pending / dead-lettered) is marked done as a
   * no-op so it can never net after the reversal; likewise a
   * `disbursement.reversed` row never runs while the disbursement is `paid`.
   */
  async dispatchFeeOutboxRow(
    row: ScholarshipFeeOutboxRow,
    now: Date = new Date(),
  ): Promise<'done' | 'retry' | 'failed'> {
    const outbox = this.feeOutbox;
    if (!outbox) return 'retry';
    try {
      const disbursement = await this.repository.findDisbursementById(
        row.disbursementId,
        row.tenantId,
      );
      const application = disbursement
        ? await this.repository.findApplicationById(disbursement.applicationId, row.tenantId)
        : null;
      // Superseded rows: the event no longer matches the current status -> no-op.
      const superseded =
        !!disbursement &&
        (row.event === 'disbursement.paid'
          ? disbursement.paymentStatus !== 'paid'
          : disbursement.paymentStatus === 'paid');
      if (disbursement && application && !superseded) {
        const program = await this.repository.findProgramById(application.programId, row.tenantId);
        const currency = program?.currency ?? 'INR';
        if (row.event === 'disbursement.paid') {
          if (!this.onDisbursementPaid) throw new Error('onDisbursementPaid hook not configured');
          await this.onDisbursementPaid({
            tenantId: row.tenantId,
            disbursementId: disbursement.id,
            applicationId: application.id,
            applicantId: application.applicantId,
            amount: disbursement.amount,
            amountCents: disbursement.amountCents,
            currency,
          });
        } else {
          if (!this.onDisbursementReversed) {
            throw new Error('onDisbursementReversed hook not configured');
          }
          await this.onDisbursementReversed({
            tenantId: row.tenantId,
            disbursementId: disbursement.id,
            applicationId: application.id,
            applicantId: application.applicantId,
            amountCents: disbursement.amountCents,
            currency,
          });
        }
      }
      await outbox.markDone(row.tenantId, row.id);
      return 'done';
    } catch (error: unknown) {
      const attempt = row.attempts + 1;
      const dead = attempt >= this.feeOutboxMaxAttempts;
      await outbox.markAttemptFailed(
        row.tenantId,
        row.id,
        errorMessage(error),
        new Date(now.getTime() + outboxBackoffMs(attempt)),
        dead ? 'failed' : 'pending',
      );
      if (!dead) this.feeOutboxRetryTenants.add(row.tenantId);
      return dead ? 'failed' : 'retry';
    }
  }

  /**
   * PRC-H084 retry worker: deliver due pending rows oldest-first. A disbursement
   * whose earlier row fails in this pass is skipped so paid/reversed stay ordered.
   */
  async drainFeeOutbox(
    tenantId: string,
    options: { now?: Date; limit?: number } = {},
  ): Promise<FeeOutboxDrainResult> {
    const result: FeeOutboxDrainResult = { processed: 0, done: 0, retried: 0, failed: 0 };
    if (!this.feeOutbox || !(await this.feeOutbox.isAvailable())) return result;
    const now = options.now ?? new Date();
    const blocked = new Set<string>();
    for (const row of await this.feeOutbox.listDue(tenantId, now, options.limit ?? 100)) {
      if (blocked.has(row.disbursementId)) continue;
      result.processed += 1;
      const outcome = await this.dispatchFeeOutboxRow(row, now);
      if (outcome === 'done') result.done += 1;
      else {
        blocked.add(row.disbursementId);
        if (outcome === 'failed') result.failed += 1;
        else result.retried += 1;
      }
    }
    // Keep the retry hint while any row is still pending (incl. not yet due).
    const stillPending = (await this.feeOutbox.listOpen(tenantId, 500)).some(
      (r) => r.status === 'pending',
    );
    if (!stillPending) this.feeOutboxRetryTenants.delete(tenantId);
    return result;
  }

  /** PRC-H084: drain every tenant with in-process retry work (interval worker). */
  async drainFeeOutboxRetries(now: Date = new Date()): Promise<FeeOutboxDrainResult> {
    const total: FeeOutboxDrainResult = { processed: 0, done: 0, retried: 0, failed: 0 };
    for (const tenantId of [...this.feeOutboxRetryTenants]) {
      const r = await this.drainFeeOutbox(tenantId, { now });
      total.processed += r.processed;
      total.done += r.done;
      total.retried += r.retried;
      total.failed += r.failed;
    }
    return total;
  }

  /** PRC-H084 reconcile view: undelivered (pending + dead-lettered) outbox rows. */
  async listOpenFeeOutbox(tenantId: string, limit = 100): Promise<ScholarshipFeeOutboxRow[]> {
    if (!this.feeOutbox || !(await this.feeOutbox.isAvailable())) return [];
    return this.feeOutbox.listOpen(tenantId, limit);
  }

  /**
   * PRC-H084 replay: requeue dead-lettered rows (one, or all for the tenant) and
   * drain immediately. Idempotent hooks guarantee a replay nets once.
   */
  async replayFeeOutbox(
    tenantId: string,
    options: { id?: string; now?: Date } = {},
  ): Promise<FeeOutboxDrainResult> {
    const outbox = this.feeOutbox;
    if (!outbox || !(await outbox.isAvailable())) {
      return { processed: 0, done: 0, retried: 0, failed: 0 };
    }
    const now = options.now ?? new Date();
    const rows = options.id
      ? [await outbox.findById(tenantId, options.id)].filter(
          (r): r is ScholarshipFeeOutboxRow => r !== null,
        )
      : await outbox.listOpen(tenantId, 500);
    if (options.id && rows.length === 0) {
      throw new NotFoundError(`Fee outbox row '${options.id}' not found`);
    }
    for (const row of rows) {
      if (row.status !== 'done') await outbox.requeue(tenantId, row.id, now);
    }
    return this.drainFeeOutbox(tenantId, { now });
  }

  /**
   * List disbursements for an application.
   */
  async listDisbursementsByApplication(
    tenantId: string,
    applicationId: string,
  ): Promise<DisbursementEntity[]> {
    return this.repository.listDisbursementsByApplication(applicationId, tenantId);
  }

  /**
   * List disbursements with pagination and filtering.
   */
  async listDisbursements(
    tenantId: string,
    filter: DisbursementFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<DisbursementEntity>> {
    return this.repository.listDisbursements(tenantId, filter, pagination);
  }

  // ─── Compliance Operations ───────────────────────────────────────────────

  /**
   * Record recipient compliance status.
   * Requirement 11.4: Track recipient compliance.
   *
   * @throws NotFoundError if application not found
   * @throws BusinessRuleError if application is not approved
   */
  async recordCompliance(
    tenantId: string,
    input: RecipientComplianceInput,
    /** Authenticated evaluator (JWT sub). Body evaluatorId is ignored (PRC-L345). */
    evaluatorId: string | null = null,
    // PRC-M013: verified caller; the repository audits in the mutation transaction.
    auditActor?: ScholarshipAuditActor,
  ): Promise<ComplianceRecordEntity> {
    const application = await this.repository.findApplicationById(input.applicationId, tenantId);
    if (!application) {
      throw new NotFoundError(`Scholarship application with id '${input.applicationId}' not found`);
    }

    if (application.status !== 'approved') {
      throw new BusinessRuleError('Compliance can only be recorded for approved applications');
    }

    const record: Omit<ComplianceRecordEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      applicationId: input.applicationId,
      complianceType: input.complianceType as ComplianceRecordEntity['complianceType'],
      status: input.status as ComplianceRecordEntity['status'],
      evaluationDate: input.evaluationDate,
      details: input.details ?? null,
      evaluatorId: evaluatorId && EVALUATOR_UUID.test(evaluatorId) ? evaluatorId : null,
    };

    return this.repository.createComplianceRecord(
      record,
      scholarshipAuditFactory(auditActor, {
        action: 'compliance.record',
        entityType: 'scholarship_compliance',
        operation: 'CREATE',
        project: auditCompliance,
      }),
    );
  }

  /**
   * Get compliance records for an application.
   */
  async getComplianceRecords(
    tenantId: string,
    applicationId: string,
  ): Promise<ComplianceRecordEntity[]> {
    return this.repository.listComplianceRecords(applicationId, tenantId);
  }

  // ─── Report Operations ───────────────────────────────────────────────────

  /**
   * Generate utilization report.
   * Requirement 11.5: Generate reports on scholarship utilization by program, area, gender, and institution.
   */
  async getUtilizationReport(
    tenantId: string,
    query: UtilizationReportQuery,
  ): Promise<UtilizationReportData> {
    const filter: UtilizationReportFilter = {
      programId: query.programId,
      areaId: query.areaId,
      gender: query.gender,
      institutionId: query.institutionId,
      startDate: query.startDate,
      endDate: query.endDate,
      groupBy: query.groupBy as UtilizationReportFilter['groupBy'],
    };

    return this.repository.getUtilizationReport(tenantId, filter);
  }
}
