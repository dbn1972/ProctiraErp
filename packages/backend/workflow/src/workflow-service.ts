/**
 * Workflow Service
 *
 * Business logic for the Workflow Engine.
 *
 * Requirements:
 * - 13.1: Multi-step approval workflows with configurable states, transitions, and assignee rules
 * - 13.2: Assigning workflow steps to roles/users based on Area_Hierarchy and institution context
 * - 13.3: Record transitions with timestamp, actor, and comments
 * - 13.4: Parallel and sequential approval paths with configurable escalation rules
 * - 13.6: Timeout-based escalation to next level with notification
 */
import {
  NotFoundError,
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  ValidationError,
  WorkflowStateType,
} from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';
import { v4 as uuidv4 } from 'uuid';

import { DEFAULT_ESCALATION_MINUTES, type EscalationService } from './escalation-service.js';
import {
  filterVisibleInstances,
  isAssignee,
  type TransitionActor,
  type VisibilityOptions,
} from './instance-visibility.js';
import type {
  CreateWorkflowDefinitionInput,
  EscalationRuleInput,
  UpdateWorkflowDefinitionInput,
  CreateWorkflowInstanceInput,
  TransitionRequestInput,
  WorkflowStateInput,
  WorkflowTransitionInput,
} from './schemas.js';
import { evaluateTransitionConditions } from './transition-conditions.js';
import type {
  WorkflowRepository,
  WorkflowDefinitionEntity,
  WorkflowDefinitionFilter,
  WorkflowInstanceEntity,
  WorkflowInstanceFilter,
  WorkflowInstanceStatus,
  TransitionAuditEntity,
} from './workflow-repository.js';

export { isAssignee, type TransitionActor } from './instance-visibility.js';

/** DR39 / PRC-M638: store every escalation rule with its duration (48 hours when omitted). */
function withEscalationDefaults(
  rules: EscalationRuleInput[] | undefined,
): EscalationRuleInput[] | undefined {
  return rules?.map((rule) => ({
    ...rule,
    durationMinutes: rule.durationMinutes ?? DEFAULT_ESCALATION_MINUTES,
  }));
}

/**
 * Service handling workflow engine business logic.
 */
export class WorkflowService {
  private escalationService: EscalationService | null = null;
  /**
   * PRC-H110: when true, definitions carrying escalationRules are rejected
   * (422) while no escalation publisher/consumer is wired. Default false:
   * accepted, and escalation health reports degraded instead.
   */
  private rejectUnwiredEscalations = false;
  private escalationsWired = false;

  constructor(private readonly repository: WorkflowRepository) {}

  /**
   * Set the escalation service for scheduling escalation timers.
   * Optional — if not set, escalation scheduling is skipped.
   */
  setEscalationService(escalationService: EscalationService): void {
    this.escalationService = escalationService;
  }

  /** PRC-H110: record whether escalations will actually be processed. */
  setEscalationWiring(wired: boolean, rejectUnwired: boolean): void {
    this.escalationsWired = wired;
    this.rejectUnwiredEscalations = rejectUnwired;
  }

  private assertEscalationsProcessable(rules: readonly unknown[] | null | undefined): void {
    if (!this.rejectUnwiredEscalations || this.escalationsWired) return;
    if (rules && rules.length > 0) {
      throw new BusinessRuleError(
        'Escalation rules are not supported: no escalation worker is configured (WORKFLOW_REJECT_UNWIRED_ESCALATIONS=true)',
      );
    }
  }

  // ─── Workflow Definition CRUD ────────────────────────────────────────────

  /**
   * Create a new workflow definition.
   *
   * Validates:
   * - Exactly one INITIAL state exists
   * - At least one FINAL state exists
   * - All transition fromStateId/toStateId reference valid state IDs
   * - Escalation rules reference valid state IDs
   *
   * @throws ValidationError if definition structure is invalid
   */
  async createDefinition(
    tenantId: string,
    input: CreateWorkflowDefinitionInput,
  ): Promise<WorkflowDefinitionEntity> {
    this.validateDefinitionStructure(input.states, input.transitions, input.escalationRules ?? []);
    this.assertEscalationsProcessable(input.escalationRules);

    const definition: Omit<WorkflowDefinitionEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      name: input.name,
      entityType: input.entityType,
      description: input.description ?? null,
      states: input.states,
      transitions: input.transitions,
      escalationRules: withEscalationDefaults(input.escalationRules) ?? null,
      version: 1,
    };

    return this.repository.createDefinition(definition);
  }

  /**
   * Get a workflow definition by ID.
   *
   * @throws NotFoundError if definition not found
   */
  async getDefinition(tenantId: string, id: string): Promise<WorkflowDefinitionEntity> {
    const definition = await this.repository.findDefinitionById(id, tenantId);
    if (!definition) {
      throw new NotFoundError(`Workflow definition with id '${id}' not found`);
    }
    return definition;
  }

  /**
   * Update a workflow definition.
   *
   * PRC-M462 (owner decision 2026-11-21): a structural edit (states,
   * transitions or escalation rules) creates the next version; live instances
   * keep running the version they started on. Name/description edits keep the
   * version. The write is a compare-and-set on the version read here.
   *
   * @throws NotFoundError if definition not found
   * @throws ValidationError if updated structure is invalid
   * @throws ConflictError if the definition was edited concurrently
   */
  async updateDefinition(
    tenantId: string,
    id: string,
    input: UpdateWorkflowDefinitionInput,
  ): Promise<WorkflowDefinitionEntity> {
    const existing = await this.repository.findDefinitionById(id, tenantId);
    if (!existing) {
      throw new NotFoundError(`Workflow definition with id '${id}' not found`);
    }

    // If states or transitions are being updated, validate the new structure
    const newStates = input.states ?? existing.states;
    const newTransitions = input.transitions ?? existing.transitions;
    const newEscalationRules = input.escalationRules ?? existing.escalationRules ?? [];

    if (input.states || input.transitions || input.escalationRules) {
      this.validateDefinitionStructure(newStates, newTransitions, newEscalationRules);
    }

    const updateData: Partial<WorkflowDefinitionEntity> = {};
    if (input.name !== undefined) updateData.name = input.name;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.states !== undefined) updateData.states = input.states;
    if (input.transitions !== undefined) updateData.transitions = input.transitions;
    this.assertEscalationsProcessable(input.escalationRules);
    if (input.escalationRules !== undefined)
      updateData.escalationRules = withEscalationDefaults(input.escalationRules) ?? null;
    const structural =
      input.states !== undefined ||
      input.transitions !== undefined ||
      input.escalationRules !== undefined;
    if (structural) updateData.version = existing.version + 1;

    const updated = await this.repository.updateDefinition(
      id,
      tenantId,
      updateData,
      existing.version,
    );
    if (!updated) {
      if (await this.repository.findDefinitionById(id, tenantId)) {
        throw new ConflictError('Workflow definition was modified concurrently; reload and retry');
      }
      throw new NotFoundError(`Workflow definition with id '${id}' not found`);
    }

    return updated;
  }

  /**
   * Delete a workflow definition.
   *
   * PRC-M462 (owner decision 2026-11-21): allowed only when no instance is
   * ACTIVE. The definition is soft-deleted so completed and cancelled
   * instances keep their version and history.
   *
   * @throws NotFoundError if definition not found
   * @throws ConflictError (409) with the count while live instances exist
   */
  async deleteDefinition(tenantId: string, id: string): Promise<void> {
    const result = await this.repository.deleteDefinition(id, tenantId);
    if (result.deleted) return;
    if (result.reason === 'live_instances') {
      throw new ConflictError(
        `Cannot delete workflow definition: ${result.liveInstances} active instance(s)`,
      );
    }
    throw new NotFoundError(`Workflow definition with id '${id}' not found`);
  }

  /**
   * List workflow definitions with pagination and filtering.
   */
  async listDefinitions(
    tenantId: string,
    filter: WorkflowDefinitionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowDefinitionEntity>> {
    return this.repository.listDefinitions(tenantId, filter, pagination);
  }

  // ─── Workflow Instance Operations ────────────────────────────────────────

  /**
   * Create a workflow instance linked to an entity.
   *
   * The instance starts at the INITIAL state of the workflow definition.
   *
   * @throws NotFoundError if workflow definition not found
   * @throws ValidationError if definition has no INITIAL state
   */
  async createInstance(
    tenantId: string,
    input: CreateWorkflowInstanceInput,
  ): Promise<WorkflowInstanceEntity> {
    const definition = await this.repository.findDefinitionById(
      input.workflowDefinitionId,
      tenantId,
    );
    if (!definition) {
      throw new NotFoundError(
        `Workflow definition with id '${input.workflowDefinitionId}' not found`,
      );
    }

    // PRC-M461: an instance runs the definition written for its entity type.
    if (input.entityType !== definition.entityType) {
      throw new ValidationError(
        `Workflow definition '${definition.id}' applies to '${definition.entityType}', not '${input.entityType}'`,
      );
    }

    // Find the initial state
    const initialState = definition.states.find((s) => s.type === WorkflowStateType.INITIAL);
    if (!initialState) {
      throw new ValidationError('Workflow definition has no INITIAL state');
    }

    // PRC-M462: one ACTIVE instance per (definition, entity); db/sql/383 backs this
    // check against a concurrent create (the repository maps the 23505 to 409).
    const live = await this.repository.listInstances(
      tenantId,
      {
        workflowDefinitionId: definition.id,
        entityType: input.entityType,
        entityId: input.entityId,
        status: 'ACTIVE',
      },
      { page: 1, pageSize: 1 },
    );
    if (live.meta.totalItems > 0) {
      throw new ConflictError('This entity already has an active instance of this workflow');
    }

    const instance: Omit<WorkflowInstanceEntity, 'createdAt' | 'updatedAt'> = {
      id: uuidv4(),
      tenantId,
      workflowDefinitionId: input.workflowDefinitionId,
      // PRC-M462: the instance runs the version validated above, whatever edits follow.
      definitionVersion: definition.version,
      entityType: input.entityType,
      entityId: input.entityId,
      currentStateId: initialState.id,
      status: 'ACTIVE',
      metadata: input.metadata ?? null,
      approvals: [],
    };

    const created = await this.repository.createInstance(instance);

    // Schedule escalation if escalation rules exist for the initial state (Requirement 13.6)
    if (this.escalationService) {
      await this.escalationService.scheduleEscalation(
        tenantId,
        created.id,
        initialState.id,
        input.workflowDefinitionId,
        created.definitionVersion,
      );
    }

    return created;
  }

  /**
   * Get a workflow instance by ID.
   *
   * @throws NotFoundError if instance not found
   */
  async getInstance(tenantId: string, instanceId: string): Promise<WorkflowInstanceEntity> {
    const instance = await this.repository.findInstanceById(instanceId, tenantId);
    if (!instance) {
      throw new NotFoundError(`Workflow instance with id '${instanceId}' not found`);
    }
    return instance;
  }

  /**
   * Perform a state transition on a workflow instance.
   *
   * Validates:
   * - Instance exists and is ACTIVE
   * - The requested transition is defined in the workflow definition
   * - The transition originates from the current state
   * - For parallel paths: tracks approvals and only transitions when requiredApprovals is met
   *
   * Records an audit entry for the transition (Requirement 13.3).
   *
   * @throws NotFoundError if instance or definition not found
   * @throws BusinessRuleError if transition is not allowed or instance is not active
   */
  async transition(
    tenantId: string,
    instanceId: string,
    input: TransitionRequestInput,
    actor?: TransitionActor,
  ): Promise<WorkflowInstanceEntity> {
    // PRC-M490: an explicit actor (HTTP route) wins over any body-supplied actorId.
    const actorId = actor?.id ?? input.actorId;
    if (!actorId) {
      throw new ValidationError('Transition actor is required');
    }
    const instance = await this.repository.findInstanceById(instanceId, tenantId);
    if (!instance) {
      throw new NotFoundError(`Workflow instance with id '${instanceId}' not found`);
    }

    if (instance.status !== 'ACTIVE') {
      throw new BusinessRuleError(
        `Cannot transition instance in '${instance.status}' status. Only ACTIVE instances can be transitioned.`,
      );
    }

    // PRC-M462: validate against the version this instance runs, not the latest edit.
    const definition = await this.repository.findDefinitionById(
      instance.workflowDefinitionId,
      tenantId,
      instance.definitionVersion,
    );
    if (!definition) {
      throw new NotFoundError(
        `Workflow definition with id '${instance.workflowDefinitionId}' not found`,
      );
    }

    // Find the matching transition
    const validTransition = definition.transitions.find(
      (t) => t.fromStateId === instance.currentStateId && t.action === input.action,
    );

    if (!validTransition) {
      throw new BusinessRuleError(
        `Transition '${input.action}' is not allowed from state '${instance.currentStateId}'`,
      );
    }

    // PRC-M461 (DR49): every condition must hold on the instance metadata; unknown fields fail closed.
    if (!evaluateTransitionConditions(validTransition.conditions, instance.metadata)) {
      throw new BusinessRuleError(
        `Transition '${input.action}' conditions are not met for this ${instance.entityType}`,
      );
    }

    // PRC-M490: only the assignee of the current state may act on it.
    if (actor) {
      const currentState = definition.states.find((st) => st.id === instance.currentStateId);
      if (!currentState || !isAssignee(currentState, actor)) {
        throw new ForbiddenError('You are not assigned to the current workflow state');
      }
    }
    // PRC-M490: one approval per actor per state+action, so a single user cannot satisfy
    // requiredApprovals by transitioning repeatedly.
    const alreadyApproved = instance.approvals.some(
      (a) =>
        a.stateId === instance.currentStateId && a.action === input.action && a.actorId === actorId,
    );
    if (alreadyApproved) {
      throw new ConflictError('You have already recorded this action for the current state');
    }
    // Handle parallel approval paths (Requirement 13.4)
    const requiredApprovals = validTransition.requiredApprovals ?? 1;

    // Record this approval
    const newApproval = {
      stateId: instance.currentStateId,
      actorId,
      action: input.action,
      timestamp: new Date(),
    };

    const updatedApprovals = [...instance.approvals, newApproval];

    // Count approvals for this specific state+action combination
    const approvalsForTransition = updatedApprovals.filter(
      (a) => a.stateId === instance.currentStateId && a.action === input.action,
    );

    let newStateId = instance.currentStateId;
    let newStatus: WorkflowInstanceStatus = 'ACTIVE';
    let approvalsToStore = updatedApprovals;

    // Only transition if we have enough approvals
    if (approvalsForTransition.length >= requiredApprovals) {
      newStateId = validTransition.toStateId;
      // AIT-T04-001/002: entering a state starts a new round there. Approvals recorded on
      // an earlier visit (before a send-back) neither count towards requiredApprovals nor
      // trip the one-approval-per-actor guard on the next visit.
      approvalsToStore = updatedApprovals.filter((a) => a.stateId !== newStateId);

      // Check if the new state is a FINAL state
      const targetState = definition.states.find((s) => s.id === newStateId);
      if (targetState && targetState.type === WorkflowStateType.FINAL) {
        newStatus = 'COMPLETED';
      }
    }

    // Record the audit entry (Requirement 13.3)
    const auditRecord: TransitionAuditEntity = {
      id: uuidv4(),
      tenantId,
      instanceId,
      fromStateId: instance.currentStateId,
      toStateId: newStateId,
      action: input.action,
      actorId,
      comments: input.comments ?? null,
      timestamp: new Date(),
    };

    // PRC-M457 / NEW-g7_platform-010: apply the approval + state advance with an
    // optimistic guard on the state and approval count observed at read time. Two
    // concurrent transitions therefore cannot both win: the loser's conditional
    // update affects zero rows and we fail closed with a 409 instead of recording a
    // lost update or a double transition past a required-approval gate. The audit row
    // is written only after the update commits, so a conflict leaves no orphan.
    const updated = await this.repository.updateInstance(
      instanceId,
      tenantId,
      {
        currentStateId: newStateId,
        status: newStatus,
        approvals: approvalsToStore,
      },
      { currentStateId: instance.currentStateId, approvalCount: instance.approvals.length },
    );

    if (!updated) {
      throw new ConflictError(
        'Workflow instance was modified by a concurrent transition; please retry',
      );
    }

    await this.repository.createAuditRecord(auditRecord);

    // Schedule escalation for the new state if it changed (Requirement 13.6)
    if (this.escalationService && newStateId !== instance.currentStateId) {
      await this.escalationService.scheduleEscalation(
        tenantId,
        instanceId,
        newStateId,
        instance.workflowDefinitionId,
        instance.definitionVersion,
      );
    }

    return updated;
  }

  /**
   * Get the transition audit history for a workflow instance.
   *
   * @throws NotFoundError if instance not found
   */
  async getAuditHistory(tenantId: string, instanceId: string): Promise<TransitionAuditEntity[]> {
    const instance = await this.repository.findInstanceById(instanceId, tenantId);
    if (!instance) {
      throw new NotFoundError(`Workflow instance with id '${instanceId}' not found`);
    }

    return this.repository.getAuditHistory(instanceId, tenantId);
  }

  /**
   * List workflow instances with pagination and filtering.
   */
  async listInstances(
    tenantId: string,
    filter: WorkflowInstanceFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowInstanceEntity>> {
    return this.repository.listInstances(tenantId, filter, pagination);
  }

  /**
   * PRC-M491: caller-scoped instance list. Loads the filtered set (bounded), applies
   * entity-type visibility, `mine` assignee matching and priority/SLA filters, then
   * paginates so `totalItems` matches the filtered result.
   */
  async listInstancesForActor(
    tenantId: string,
    filter: WorkflowInstanceFilter,
    pagination: PaginationOptions,
    actor: TransitionActor,
    options: VisibilityOptions = {},
  ): Promise<PaginatedResult<WorkflowInstanceEntity>> {
    const MAX_SCAN = 5000;
    const CHUNK = 500;
    const all: WorkflowInstanceEntity[] = [];
    for (let page = 1; all.length < MAX_SCAN; page += 1) {
      const chunk = await this.repository.listInstances(tenantId, filter, {
        page,
        pageSize: CHUNK,
      });
      all.push(...chunk.data);
      if (chunk.data.length < CHUNK || page >= chunk.meta.totalPages) break;
    }
    const definitions = new Map<string, WorkflowDefinitionEntity>();
    if (options.mine) {
      for (const id of new Set(all.map((i) => i.workflowDefinitionId))) {
        const def = await this.repository.findDefinitionById(id, tenantId);
        if (def) definitions.set(id, def);
      }
    }
    const visible = filterVisibleInstances(all, definitions, actor, options);
    const page = Math.max(1, pagination.page);
    const pageSize = Math.max(1, pagination.pageSize);
    return {
      data: visible.slice((page - 1) * pageSize, page * pageSize),
      meta: {
        page,
        pageSize,
        totalItems: visible.length,
        totalPages: Math.ceil(visible.length / pageSize),
      },
    };
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────

  /**
   * Validates the structural integrity of a workflow definition.
   *
   * Ensures:
   * - Exactly one INITIAL state
   * - At least one FINAL state
   * - All transition references point to valid states
   * - Escalation rules reference valid states
   * - No duplicate state IDs
   */
  private validateDefinitionStructure(
    states: WorkflowStateInput[],
    transitions: WorkflowTransitionInput[],
    escalationRules: {
      stateId: string;
      escalateToStateId: string;
      durationMinutes?: number;
      notifyRoleId?: string;
    }[],
  ): void {
    const stateIds = new Set(states.map((s) => s.id));

    // Check for duplicate state IDs
    if (stateIds.size !== states.length) {
      throw new ValidationError('Duplicate state IDs found in workflow definition');
    }

    // Validate exactly one INITIAL state
    const initialStates = states.filter((s) => s.type === WorkflowStateType.INITIAL);
    if (initialStates.length === 0) {
      throw new ValidationError('Workflow definition must have exactly one INITIAL state');
    }
    if (initialStates.length > 1) {
      throw new ValidationError(
        'Workflow definition must have exactly one INITIAL state, found multiple',
      );
    }

    // Validate at least one FINAL state
    const finalStates = states.filter((s) => s.type === WorkflowStateType.FINAL);
    if (finalStates.length === 0) {
      throw new ValidationError('Workflow definition must have at least one FINAL state');
    }

    // Validate transition references
    for (const transition of transitions) {
      if (!stateIds.has(transition.fromStateId)) {
        throw new ValidationError(
          `Transition '${transition.id}' references unknown fromStateId '${transition.fromStateId}'`,
        );
      }
      if (!stateIds.has(transition.toStateId)) {
        throw new ValidationError(
          `Transition '${transition.id}' references unknown toStateId '${transition.toStateId}'`,
        );
      }
    }

    // Validate escalation rule references
    for (const rule of escalationRules) {
      if (!stateIds.has(rule.stateId)) {
        throw new ValidationError(`Escalation rule references unknown stateId '${rule.stateId}'`);
      }
      if (!stateIds.has(rule.escalateToStateId)) {
        throw new ValidationError(
          `Escalation rule references unknown escalateToStateId '${rule.escalateToStateId}'`,
        );
      }
    }
  }
}
