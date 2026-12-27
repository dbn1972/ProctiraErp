/**
 * Workflow Repository Interface
 *
 * Defines the data access contract for workflow definitions, instances, and audit records.
 * Implementations can target PostgreSQL (production) or in-memory (testing).
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import type {
  WorkflowStateInput,
  WorkflowTransitionInput,
  EscalationRuleInput,
} from './schemas.js';

// ─── Workflow Definition Entity ──────────────────────────────────────────────

export interface WorkflowDefinitionEntity {
  id: string;
  tenantId: string;
  name: string;
  entityType: string;
  description: string | null;
  states: WorkflowStateInput[];
  transitions: WorkflowTransitionInput[];
  escalationRules: EscalationRuleInput[] | null;
  /**
   * PRC-M462: current version. Each structural edit (states, transitions,
   * escalation rules) creates the next version; earlier versions stay readable
   * for the instances that run them (db/sql/380).
   */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** PRC-M462: outcome of {@link WorkflowRepository.deleteDefinition}. */
export type DeleteDefinitionResult =
  | { deleted: true }
  | { deleted: false; reason: 'not_found' }
  | { deleted: false; reason: 'live_instances'; liveInstances: number };

// ─── Workflow Instance Entity ────────────────────────────────────────────────

export type WorkflowInstanceStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';

export interface ApprovalRecord {
  stateId: string;
  actorId: string;
  action: string;
  timestamp: Date;
}

export interface WorkflowInstanceEntity {
  id: string;
  tenantId: string;
  workflowDefinitionId: string;
  /** PRC-M462: the definition version this instance runs (pinned at creation). */
  definitionVersion: number;
  entityType: string;
  entityId: string;
  currentStateId: string;
  status: WorkflowInstanceStatus;
  metadata: Record<string, unknown> | null;
  approvals: ApprovalRecord[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Optimistic-concurrency guard for {@link WorkflowRepository.updateInstance}
 * (PRC-M457 / NEW-g7_platform-010).
 */
export interface InstanceUpdateGuard {
  /** The current_state_id the caller observed when it read the instance. */
  currentStateId: string;
  /** The number of approvals the caller observed when it read the instance. */
  approvalCount: number;
}

// ─── Transition Audit Entity ─────────────────────────────────────────────────
export interface TransitionAuditEntity {
  id: string;
  tenantId: string;
  instanceId: string;
  fromStateId: string;
  toStateId: string;
  action: string;
  actorId: string;
  comments: string | null;
  timestamp: Date;
}

// ─── Repository Filters ──────────────────────────────────────────────────────

export interface WorkflowDefinitionFilter {
  entityType?: string;
}

export interface WorkflowInstanceFilter {
  entityType?: string;
  entityId?: string;
  status?: WorkflowInstanceStatus;
  workflowDefinitionId?: string;
}

// ─── Repository Interface ────────────────────────────────────────────────────

export interface WorkflowRepository {
  // Workflow Definition operations
  createDefinition(
    entity: Omit<WorkflowDefinitionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowDefinitionEntity>;
  /**
   * Without `version`: the current, not deleted definition. With `version`
   * (PRC-M462): the definition with that version's states, transitions and
   * escalation rules, also when the definition was edited or deleted since.
   */
  findDefinitionById(
    id: string,
    tenantId: string,
    version?: number,
  ): Promise<WorkflowDefinitionEntity | null>;
  /**
   * PRC-M462: when `data.version` is set, the edit is structural and the new
   * version's content is stored alongside. `expectedVersion` makes the write a
   * compare-and-set; a miss (or a deleted / unknown id) returns null.
   */
  updateDefinition(
    id: string,
    tenantId: string,
    data: Partial<WorkflowDefinitionEntity>,
    expectedVersion?: number,
  ): Promise<WorkflowDefinitionEntity | null>;
  /** PRC-M462: soft delete, refused while ACTIVE instances exist. */
  deleteDefinition(id: string, tenantId: string): Promise<DeleteDefinitionResult>;
  listDefinitions(
    tenantId: string,
    filter: WorkflowDefinitionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowDefinitionEntity>>;

  // Workflow Instance operations
  /**
   * PRC-M462: fails with NotFoundError when the definition was deleted, and with
   * ConflictError when the (definition, entity) already has an ACTIVE instance.
   */
  createInstance(
    entity: Omit<WorkflowInstanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowInstanceEntity>;
  findInstanceById(id: string, tenantId: string): Promise<WorkflowInstanceEntity | null>;
  updateInstance(
    id: string,
    tenantId: string,
    data: Partial<WorkflowInstanceEntity>,
    /**
     * PRC-M457 / NEW-g7_platform-010: optimistic concurrency guard. When provided,
     * the update only applies if the row still matches the expected current state and
     * approval count observed at read time; otherwise it returns null so the caller
     * can fail closed (409) instead of silently clobbering a concurrent transition.
     */
    expected?: InstanceUpdateGuard,
  ): Promise<WorkflowInstanceEntity | null>;
  listInstances(
    tenantId: string,
    filter: WorkflowInstanceFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowInstanceEntity>>;

  // Transition Audit operations
  createAuditRecord(entity: TransitionAuditEntity): Promise<TransitionAuditEntity>;
  getAuditHistory(instanceId: string, tenantId: string): Promise<TransitionAuditEntity[]>;
}
