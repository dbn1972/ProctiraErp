/**
 * Case Management Service
 *
 * Business logic for managing cases (disciplinary, counselling, complaints)
 * with status tracking, attachments, and resolution recording.
 *
 * Requirements:
 * - 13.5: THE Workflow_Engine SHALL manage cases (disciplinary, counselling, complaints)
 *         with status tracking, attachments, and resolution recording
 */
import { NotFoundError, BusinessRuleError, ForbiddenError } from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import {
  canAccessCase,
  caseScopeFor,
  caseTypesFor,
  isTenantWideCaseRole,
  type CasePrincipal,
} from './case-access.js';
import type { CaseRepository, CaseEntity, CaseFilter } from './case-repository.js';
import type {
  CreateCaseInput,
  UpdateCaseInput,
  AddAttachmentInput,
  ResolveCaseInput,
  CaseStatus,
  CaseAttachmentInput,
} from './case-schemas.js';

// ─── Valid Status Transitions ────────────────────────────────────────────────

/**
 * Defines valid status transitions for cases.
 * Cases follow a lifecycle: open → in_progress → pending_review → resolved → closed
 * Escalation can happen from open, in_progress or pending_review states.
 *
 * PRC-M460 (DR49): review cannot be skipped and a resolution record is required
 * to close. Only a resolved case closes; an escalated case goes back to work.
 * 'resolved' is reached through resolveCase (which records the resolution), never PUT.
 */
const VALID_STATUS_TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  open: ['in_progress', 'escalated'],
  in_progress: ['pending_review', 'escalated'],
  pending_review: ['resolved', 'in_progress', 'escalated'],
  resolved: ['closed', 'in_progress'],
  closed: [],
  escalated: ['in_progress'],
};

/**
 * PRC-M459: the server sets the attachment id, the tenant/case-scoped storage
 * key and the uploader (the verified caller); clients send metadata only.
 */
function buildAttachment(
  tenantId: string,
  caseId: string,
  file: AddAttachmentInput,
  principal: CasePrincipal,
): CaseAttachmentInput {
  const id = uuidv4();
  return {
    id,
    fileName: file.fileName,
    fileType: file.fileType,
    fileSize: file.fileSize,
    storagePath: `tenants/${tenantId}/cases/${caseId}/attachments/${id}`,
    uploadedBy: principal.userId,
    uploadedAt: new Date().toISOString(),
  };
}

// ─── Case Service ────────────────────────────────────────────────────────────

/**
 * Service handling case management business logic.
 *
 * PRC-H111: every method takes the verified caller (`principal`). HTTP routes
 * always pass it; out-of-scope cases are reported as not found so their
 * existence is not leaked. `principal` is omitted only by trusted in-process
 * callers (jobs/tests) that already run with tenant-wide authority.
 */
export class CaseService {
  constructor(private readonly repository: CaseRepository) {}

  /** Load a case the caller may access, or throw NotFoundError. */
  private async loadAccessible(
    tenantId: string,
    caseId: string,
    principal: CasePrincipal | undefined,
  ): Promise<CaseEntity> {
    const caseEntity = await this.repository.findCaseById(caseId, tenantId);
    if (!caseEntity || (principal && !canAccessCase(caseEntity, principal))) {
      throw new NotFoundError(`Case with id '${caseId}' not found`);
    }
    return caseEntity;
  }

  /**
   * Create a new case.
   *
   * Cases start with 'open' status.
   */
  async createCase(
    tenantId: string,
    input: CreateCaseInput,
    principal?: CasePrincipal,
  ): Promise<CaseEntity> {
    // PRC-H111: scoped callers may only open cases of a type their role covers,
    // inside one of their own institutions/areas.
    if (principal && !isTenantWideCaseRole(principal)) {
      const inInstitution =
        input.institutionId !== undefined && principal.institutionIds.includes(input.institutionId);
      const inArea = input.areaId !== undefined && principal.areaIds.includes(input.areaId);
      if (!caseTypesFor(principal).includes(input.type) || !(inInstitution || inArea)) {
        throw new ForbiddenError('You may not create this case type outside your scope');
      }
    }
    const initialFiles = input.attachments ?? [];
    if (initialFiles.length > 0 && !principal) {
      throw new BusinessRuleError('Attachments require an authenticated uploader');
    }
    const caseId = uuidv4();
    const caseEntity: Omit<CaseEntity, 'createdAt' | 'updatedAt'> = {
      id: caseId,
      tenantId,
      type: input.type,
      title: input.title,
      description: input.description,
      status: 'open',
      entityType: input.entityType,
      entityId: input.entityId,
      institutionId: input.institutionId ?? null,
      areaId: input.areaId ?? null,
      assignedTo: input.assignedTo ?? null,
      priority: input.priority ?? 'medium',
      workflowInstanceId: input.workflowInstanceId ?? null,
      attachments: principal
        ? initialFiles.map((file) => buildAttachment(tenantId, caseId, file, principal))
        : [],
      resolution: null,
      metadata: input.metadata ?? null,
    };

    return this.repository.createCase(caseEntity);
  }

  /**
   * Get a case by ID.
   *
   * @throws NotFoundError if case not found
   */
  async getCase(tenantId: string, caseId: string, principal?: CasePrincipal): Promise<CaseEntity> {
    return this.loadAccessible(tenantId, caseId, principal);
  }

  /**
   * Update a case.
   *
   * Validates status transitions if status is being changed.
   *
   * @throws NotFoundError if case not found
   * @throws BusinessRuleError if status transition is invalid or case is closed
   */
  async updateCase(
    tenantId: string,
    caseId: string,
    input: UpdateCaseInput,
    principal?: CasePrincipal,
  ): Promise<CaseEntity> {
    const existing = await this.loadAccessible(tenantId, caseId, principal);

    // AIT-T04-007: a closed case is final; an edit that repeats status 'closed' is refused too.
    if (existing.status === 'closed') {
      throw new BusinessRuleError('Cannot modify a closed case');
    }

    // Validate status transition if status is being changed
    if (input.status && input.status !== existing.status) {
      const validTransitions = VALID_STATUS_TRANSITIONS[existing.status];
      if (!validTransitions.includes(input.status)) {
        throw new BusinessRuleError(
          `Cannot transition case from '${existing.status}' to '${input.status}'. ` +
            `Valid transitions: ${validTransitions.join(', ')}`,
        );
      }
      // PRC-M460: the resolution record is written by resolveCase, so PUT cannot resolve.
      if (input.status === 'resolved') {
        throw new BusinessRuleError(
          'Resolve the case with POST /workflows/cases/:caseId/resolve so the resolution is recorded',
        );
      }
      // PRC-M460: closing needs a recorded resolution.
      if (input.status === 'closed' && !existing.resolution) {
        throw new BusinessRuleError('A case can only be closed after its resolution is recorded');
      }
    }

    const updateData: Partial<CaseEntity> = {};
    if (input.title !== undefined) updateData.title = input.title;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.status !== undefined) updateData.status = input.status;
    if (input.assignedTo !== undefined) updateData.assignedTo = input.assignedTo;
    if (input.priority !== undefined) updateData.priority = input.priority;
    if (input.metadata !== undefined) updateData.metadata = input.metadata;

    const updated = await this.repository.updateCase(caseId, tenantId, updateData);
    if (!updated) {
      throw new NotFoundError(`Case with id '${caseId}' not found`);
    }

    return updated;
  }

  /**
   * Add an attachment to a case.
   *
   * @throws NotFoundError if case not found
   * @throws BusinessRuleError if case is closed
   */
  async addAttachment(
    tenantId: string,
    caseId: string,
    input: AddAttachmentInput,
    principal: CasePrincipal,
  ): Promise<CaseEntity> {
    const existing = await this.loadAccessible(tenantId, caseId, principal);

    if (existing.status === 'closed') {
      throw new BusinessRuleError('Cannot add attachments to a closed case');
    }

    const attachment = buildAttachment(tenantId, caseId, input, principal);

    const updatedAttachments = [...existing.attachments, attachment];

    const updated = await this.repository.updateCase(caseId, tenantId, {
      attachments: updatedAttachments,
    });

    if (!updated) {
      throw new NotFoundError(`Case with id '${caseId}' not found`);
    }

    return updated;
  }

  /**
   * Resolve a case with outcome and notes.
   *
   * Transitions the case to 'resolved' status and records the resolution.
   *
   * @throws NotFoundError if case not found
   * @throws BusinessRuleError if case is already resolved/closed or cannot be resolved from current status
   */
  async resolveCase(
    tenantId: string,
    caseId: string,
    input: ResolveCaseInput,
    principal?: CasePrincipal,
  ): Promise<CaseEntity> {
    const existing = await this.loadAccessible(tenantId, caseId, principal);

    if (existing.status === 'closed') {
      throw new BusinessRuleError('Cannot resolve a closed case');
    }

    if (existing.status === 'resolved') {
      throw new BusinessRuleError('Case is already resolved');
    }

    // Validate that resolution is allowed from current status
    const validTransitions = VALID_STATUS_TRANSITIONS[existing.status];
    if (!validTransitions.includes('resolved')) {
      throw new BusinessRuleError(
        `Cannot resolve case from '${existing.status}' status. ` +
          `Case must be in 'pending_review' status to be resolved.`,
      );
    }

    const resolution = {
      outcome: input.outcome,
      resolvedBy: input.resolvedBy,
      resolvedAt: new Date().toISOString(),
      notes: input.notes,
      followUpRequired: input.followUpRequired,
      followUpDate: input.followUpDate,
    };

    const updated = await this.repository.updateCase(caseId, tenantId, {
      status: 'resolved',
      resolution,
    });

    if (!updated) {
      throw new NotFoundError(`Case with id '${caseId}' not found`);
    }

    return updated;
  }

  /**
   * List cases with pagination and filtering.
   */
  async listCases(
    tenantId: string,
    filter: CaseFilter,
    pagination: PaginationOptions,
    principal?: CasePrincipal,
  ): Promise<PaginatedResult<CaseEntity>> {
    // PRC-H111: the scope comes from the principal, never from query params.
    const scope = principal ? caseScopeFor(principal) : filter.scope;
    return this.repository.listCases(tenantId, { ...filter, scope }, pagination);
  }

  /**
   * Get valid status transitions for a case's current status.
   */
  getValidTransitions(currentStatus: CaseStatus): CaseStatus[] {
    return VALID_STATUS_TRANSITIONS[currentStatus] ?? [];
  }
}
