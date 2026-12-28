/**
 * In-Memory Workflow Repository
 *
 * Used for unit testing without database dependencies.
 * Stores workflow definitions, instances, and audit records in memory.
 */
import { ConflictError, NotFoundError } from '@proctira/common';
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

import type {
  WorkflowRepository,
  DeleteDefinitionResult,
  WorkflowDefinitionEntity,
  WorkflowDefinitionFilter,
  WorkflowInstanceEntity,
  WorkflowInstanceFilter,
  TransitionAuditEntity,
  InstanceUpdateGuard,
} from './workflow-repository.js';

type DefinitionStructure = Pick<
  WorkflowDefinitionEntity,
  'states' | 'transitions' | 'escalationRules'
>;

export class InMemoryWorkflowRepository implements WorkflowRepository {
  private definitions: WorkflowDefinitionEntity[] = [];
  /** PRC-M462: soft-deleted definition keys (`tenantId:id`). */
  private deleted = new Set<string>();
  /** PRC-M462: `tenantId:id:version` -> that version's structure. */
  private versions = new Map<string, DefinitionStructure>();
  private instances: WorkflowInstanceEntity[] = [];
  private auditRecords: TransitionAuditEntity[] = [];

  // ─── Definition Operations ───────────────────────────────────────────────

  async createDefinition(
    entity: Omit<WorkflowDefinitionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowDefinitionEntity> {
    const now = new Date();
    const definition: WorkflowDefinitionEntity = {
      ...entity,
      version: entity.version ?? 1,
      createdAt: now,
      updatedAt: now,
    };
    this.definitions.push(definition);
    this.storeVersion(definition);
    return definition;
  }

  private storeVersion(definition: WorkflowDefinitionEntity): void {
    this.versions.set(`${definition.tenantId}:${definition.id}:${definition.version}`, {
      states: definition.states,
      transitions: definition.transitions,
      escalationRules: definition.escalationRules,
    });
  }

  private isDeleted(id: string, tenantId: string): boolean {
    return this.deleted.has(`${tenantId}:${id}`);
  }

  async findDefinitionById(
    id: string,
    tenantId: string,
    version?: number,
  ): Promise<WorkflowDefinitionEntity | null> {
    const definition = this.definitions.find((d) => d.id === id && d.tenantId === tenantId);
    if (!definition) return null;
    if (version === undefined) return this.isDeleted(id, tenantId) ? null : definition;
    const structure = this.versions.get(`${tenantId}:${id}:${version}`);
    return structure ? { ...definition, ...structure, version } : null;
  }

  async updateDefinition(
    id: string,
    tenantId: string,
    data: Partial<WorkflowDefinitionEntity>,
    expectedVersion?: number,
  ): Promise<WorkflowDefinitionEntity | null> {
    const index = this.definitions.findIndex((d) => d.id === id && d.tenantId === tenantId);
    if (index === -1 || this.isDeleted(id, tenantId)) return null;

    const existing = this.definitions[index]!;
    if (expectedVersion !== undefined && existing.version !== expectedVersion) return null;
    const updated: WorkflowDefinitionEntity = {
      id: existing.id,
      tenantId: existing.tenantId,
      name: data.name ?? existing.name,
      entityType: data.entityType ?? existing.entityType,
      description: data.description !== undefined ? data.description : existing.description,
      states: data.states ?? existing.states,
      transitions: data.transitions ?? existing.transitions,
      escalationRules:
        data.escalationRules !== undefined ? data.escalationRules : existing.escalationRules,
      version: data.version ?? existing.version,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.definitions[index] = updated;
    if (updated.version !== existing.version) this.storeVersion(updated);
    return updated;
  }

  async deleteDefinition(id: string, tenantId: string): Promise<DeleteDefinitionResult> {
    const exists = this.definitions.some((d) => d.id === id && d.tenantId === tenantId);
    if (!exists || this.isDeleted(id, tenantId)) return { deleted: false, reason: 'not_found' };
    const liveInstances = this.instances.filter(
      (i) => i.tenantId === tenantId && i.workflowDefinitionId === id && i.status === 'ACTIVE',
    ).length;
    if (liveInstances > 0) return { deleted: false, reason: 'live_instances', liveInstances };
    this.deleted.add(`${tenantId}:${id}`);
    return { deleted: true };
  }

  async listDefinitions(
    tenantId: string,
    filter: WorkflowDefinitionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowDefinitionEntity>> {
    let filtered = this.definitions.filter(
      (d) => d.tenantId === tenantId && !this.isDeleted(d.id, tenantId),
    );

    if (filter.entityType) {
      filtered = filtered.filter((d) => d.entityType === filter.entityType);
    }

    const totalItems = filtered.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize);
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = filtered.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
        totalPages,
      },
    };
  }

  // ─── Instance Operations ─────────────────────────────────────────────────

  async createInstance(
    entity: Omit<WorkflowInstanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowInstanceEntity> {
    // PRC-M462: mirrors the definition lock and the one-ACTIVE-instance index (383).
    if (this.isDeleted(entity.workflowDefinitionId, entity.tenantId)) {
      throw new NotFoundError(
        `Workflow definition with id '${entity.workflowDefinitionId}' not found`,
      );
    }
    if (
      entity.status === 'ACTIVE' &&
      this.instances.some(
        (i) =>
          i.tenantId === entity.tenantId &&
          i.workflowDefinitionId === entity.workflowDefinitionId &&
          i.entityType === entity.entityType &&
          i.entityId === entity.entityId &&
          i.status === 'ACTIVE',
      )
    ) {
      throw new ConflictError('This entity already has an active instance of this workflow');
    }
    const now = new Date();
    const current = this.definitions.find(
      (d) => d.id === entity.workflowDefinitionId && d.tenantId === entity.tenantId,
    );
    const instance: WorkflowInstanceEntity = {
      ...entity,
      // A caller that read no definition pins the current version.
      definitionVersion: entity.definitionVersion ?? current?.version ?? 1,
      createdAt: now,
      updatedAt: now,
    };
    this.instances.push(instance);
    return instance;
  }

  async findInstanceById(id: string, tenantId: string): Promise<WorkflowInstanceEntity | null> {
    return this.instances.find((i) => i.id === id && i.tenantId === tenantId) ?? null;
  }

  async updateInstance(
    id: string,
    tenantId: string,
    data: Partial<WorkflowInstanceEntity>,
    expected?: InstanceUpdateGuard,
  ): Promise<WorkflowInstanceEntity | null> {
    const index = this.instances.findIndex((i) => i.id === id && i.tenantId === tenantId);
    if (index === -1) return null;

    const existing = this.instances[index]!;
    // PRC-M457 / NEW-g7_platform-010: optimistic guard — reject if the row moved
    // since the caller read it.
    if (expected) {
      if (
        existing.currentStateId !== expected.currentStateId ||
        existing.approvals.length !== expected.approvalCount
      ) {
        return null;
      }
    }
    const updated: WorkflowInstanceEntity = {
      id: existing.id,
      tenantId: existing.tenantId,
      workflowDefinitionId: data.workflowDefinitionId ?? existing.workflowDefinitionId,
      definitionVersion: existing.definitionVersion,
      entityType: data.entityType ?? existing.entityType,
      entityId: data.entityId ?? existing.entityId,
      currentStateId: data.currentStateId ?? existing.currentStateId,
      status: data.status ?? existing.status,
      metadata: data.metadata !== undefined ? data.metadata : existing.metadata,
      approvals: data.approvals ?? existing.approvals,
      createdAt: existing.createdAt,
      updatedAt: new Date(),
    };
    this.instances[index] = updated;
    return updated;
  }

  async listInstances(
    tenantId: string,
    filter: WorkflowInstanceFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowInstanceEntity>> {
    let filtered = this.instances.filter((i) => i.tenantId === tenantId);

    if (filter.entityType) {
      filtered = filtered.filter((i) => i.entityType === filter.entityType);
    }
    if (filter.entityId) {
      filtered = filtered.filter((i) => i.entityId === filter.entityId);
    }
    if (filter.status) {
      filtered = filtered.filter((i) => i.status === filter.status);
    }
    if (filter.workflowDefinitionId) {
      filtered = filtered.filter((i) => i.workflowDefinitionId === filter.workflowDefinitionId);
    }

    const totalItems = filtered.length;
    const totalPages = Math.ceil(totalItems / pagination.pageSize);
    const start = (pagination.page - 1) * pagination.pageSize;
    const data = filtered.slice(start, start + pagination.pageSize);

    return {
      data,
      meta: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalItems,
        totalPages,
      },
    };
  }

  // ─── Audit Operations ────────────────────────────────────────────────────

  async createAuditRecord(entity: TransitionAuditEntity): Promise<TransitionAuditEntity> {
    this.auditRecords.push(entity);
    return entity;
  }

  async getAuditHistory(instanceId: string, tenantId: string): Promise<TransitionAuditEntity[]> {
    return this.auditRecords
      .filter((a) => a.instanceId === instanceId && a.tenantId === tenantId)
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  }

  // ─── Test Helpers ────────────────────────────────────────────────────────

  clear(): void {
    this.definitions = [];
    this.deleted.clear();
    this.versions.clear();
    this.instances = [];
    this.auditRecords = [];
  }
}
