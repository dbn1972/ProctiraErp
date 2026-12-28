/**
 * Postgres workflow engine repositories (G-715).
 *
 * Back `WorkflowRepository` and `CaseRepository` with the tables from
 * db/sql/025_workflow_engine_schema.sql. Every statement runs inside
 * `withPgTenant` so the FORCEd RLS policies apply to the app role.
 */
import { ConflictError, NotFoundError } from '@proctira/common';
import type { PaginatedResult, PaginationOptions } from '@proctira/common';
import {
  createDatabaseSchemaReadinessCheck,
  withPgTenant,
  type PgPool,
  type PgQueryable,
} from '@proctira/database';

import type { CaseScope } from './case-access.js';
import type { CaseEntity, CaseFilter, CaseRepository } from './case-repository.js';
import type {
  CaseAttachmentInput,
  CaseResolutionInput,
  CaseStatus,
  CaseType,
} from './case-schemas.js';
import type {
  EscalationRuleInput,
  WorkflowStateInput,
  WorkflowTransitionInput,
} from './schemas.js';
import type {
  ApprovalRecord,
  DeleteDefinitionResult,
  TransitionAuditEntity,
  WorkflowDefinitionEntity,
  WorkflowDefinitionFilter,
  WorkflowInstanceEntity,
  WorkflowInstanceFilter,
  WorkflowInstanceStatus,
  WorkflowRepository,
  InstanceUpdateGuard,
} from './workflow-repository.js';

export type WorkflowPgPool = Pick<PgPool, 'query'> & Partial<Pick<PgPool, 'connect' | 'end'>>;

const ensureWorkflowEngineSchemaReady = createDatabaseSchemaReadinessCheck(
  'workflow engine',
  'workflowEngine',
);

export async function ensureWorkflowEngineSchema(pool: WorkflowPgPool): Promise<void> {
  await ensureWorkflowEngineSchemaReady(pool);
}

type Row = Record<string, unknown>;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function nullableString(value: unknown): string | null {
  return value == null ? null : String(value);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function jsonOrNull(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value);
}

function paginate<T>(
  data: T[],
  totalItems: number,
  pagination: PaginationOptions,
): PaginatedResult<T> {
  return {
    data,
    meta: {
      page: pagination.page,
      pageSize: pagination.pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pagination.pageSize),
    },
  };
}

function reviveApprovals(value: unknown): ApprovalRecord[] {
  return parseJson<ApprovalRecord[]>(value, []).map((record) => ({
    ...record,
    timestamp: toDate(record.timestamp),
  }));
}

function mapDefinition(row: Row): WorkflowDefinitionEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    entityType: String(row.entity_type),
    description: nullableString(row.description),
    states: parseJson<WorkflowStateInput[]>(row.states, []),
    transitions: parseJson<WorkflowTransitionInput[]>(row.transitions, []),
    escalationRules:
      row.escalation_rules == null
        ? null
        : parseJson<EscalationRuleInput[]>(row.escalation_rules, []),
    version: Number(row.version ?? 1),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapInstance(row: Row): WorkflowInstanceEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    workflowDefinitionId: String(row.workflow_definition_id),
    definitionVersion: Number(row.definition_version ?? 1),
    entityType: String(row.entity_type),
    entityId: String(row.entity_id),
    currentStateId: String(row.current_state_id),
    status: String(row.status) as WorkflowInstanceStatus,
    metadata: row.metadata == null ? null : parseJson<Record<string, unknown>>(row.metadata, {}),
    approvals: reviveApprovals(row.approvals),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapAudit(row: Row): TransitionAuditEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    instanceId: String(row.instance_id),
    fromStateId: String(row.from_state_id),
    toStateId: String(row.to_state_id),
    action: String(row.action),
    actorId: String(row.actor_id),
    comments: nullableString(row.comments),
    timestamp: toDate(row.occurred_at),
  };
}

function mapCase(row: Row): CaseEntity {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    type: String(row.type) as CaseType,
    title: String(row.title),
    description: String(row.description),
    status: String(row.status) as CaseStatus,
    entityType: String(row.entity_type),
    entityId: String(row.entity_id),
    institutionId: nullableString(row.institution_id),
    areaId: nullableString(row.area_id),
    assignedTo: nullableString(row.assigned_to),
    priority: (nullableString(row.priority) as CaseEntity['priority']) ?? null,
    workflowInstanceId: nullableString(row.workflow_instance_id),
    attachments: parseJson<CaseAttachmentInput[]>(row.attachments, []),
    resolution:
      row.resolution == null
        ? null
        : parseJson<CaseResolutionInput>(row.resolution, {} as CaseResolutionInput),
    metadata: row.metadata == null ? null : parseJson<Record<string, unknown>>(row.metadata, {}),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/** Builds `WHERE` fragments from optional equality filters. */
function equalityClauses(
  filters: Array<[column: string, value: string | undefined]>,
  startIndex: number,
): { sql: string; values: string[] } {
  const parts: string[] = [];
  const values: string[] = [];
  let i = startIndex;
  for (const [column, value] of filters) {
    if (value === undefined) continue;
    parts.push(`AND ${column} = $${i}`);
    values.push(value);
    i += 1;
  }
  return { sql: parts.join(' '), values };
}

/**
 * PRC-H111: parameterised SQL for the caller's case visibility scope. Mirrors
 * `caseInScope` in case-access.ts. Applied in SQL so COUNT/LIMIT stay correct.
 */
export function caseScopeClause(
  scope: CaseScope | undefined,
  startIndex: number,
): { sql: string; values: unknown[] } {
  if (!scope) return { sql: '', values: [] };
  const i = startIndex;
  return {
    sql:
      `AND (assigned_to = $${i} OR (type = ANY($${i + 1}::text[]) AND ` +
      `(institution_id = ANY($${i + 2}::text[]) OR area_id = ANY($${i + 3}::text[]))))`,
    values: [scope.assigneeId, [...scope.types], [...scope.institutionIds], [...scope.areaIds]],
  };
}

/**
 * PRC-M462: store a definition row's structure as its `version` (db/sql/382).
 * The 382 trigger already stores it for every writer (including N-1), so this
 * insert is a no-op on conflict.
 */
async function insertVersion(c: PgQueryable, row: Row): Promise<void> {
  await c.query(
    `INSERT INTO workflow_definition_versions
       (tenant_id, definition_id, version, states, transitions, escalation_rules)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)
     ON CONFLICT (tenant_id, definition_id, version) DO NOTHING`,
    [
      row.tenant_id,
      row.id,
      Number(row.version ?? 1),
      JSON.stringify(row.states ?? []),
      JSON.stringify(row.transitions ?? []),
      row.escalation_rules == null ? null : JSON.stringify(row.escalation_rules),
    ],
  );
}

abstract class PgWorkflowBase {
  constructor(protected readonly pool: WorkflowPgPool) {}

  protected async run<T>(tenantId: string, fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    await ensureWorkflowEngineSchema(this.pool);
    return withPgTenant(this.pool, tenantId, fn);
  }
}

export class PgWorkflowRepository extends PgWorkflowBase implements WorkflowRepository {
  // ─── Definitions ───────────────────────────────────────────────────────────

  async createDefinition(
    entity: Omit<WorkflowDefinitionEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowDefinitionEntity> {
    return this.run(entity.tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO workflow_definitions
           (id, tenant_id, name, entity_type, description, states, transitions, escalation_rules)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)
         RETURNING *`,
        [
          entity.id,
          entity.tenantId,
          entity.name,
          entity.entityType,
          entity.description,
          JSON.stringify(entity.states),
          JSON.stringify(entity.transitions),
          jsonOrNull(entity.escalationRules),
        ],
      );
      const created = res.rows[0] as Row;
      await insertVersion(c, created);
      return mapDefinition(created);
    });
  }

  async findDefinitionById(
    id: string,
    tenantId: string,
    version?: number,
  ): Promise<WorkflowDefinitionEntity | null> {
    return this.run(tenantId, async (c) => {
      const res =
        version === undefined
          ? await c.query(
              `SELECT * FROM workflow_definitions
                WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
              [id, tenantId],
            )
          : // PRC-M462: a pinned version stays readable after later edits or a delete.
            await c.query(
              `SELECT d.id, d.tenant_id, d.name, d.entity_type, d.description,
                      v.states, v.transitions, v.escalation_rules, v.version,
                      d.created_at, d.updated_at
                 FROM workflow_definitions d
                 JOIN workflow_definition_versions v
                   ON v.tenant_id = d.tenant_id AND v.definition_id = d.id AND v.version = $3
                WHERE d.id = $1 AND d.tenant_id = $2`,
              [id, tenantId, version],
            );
      const row = res.rows[0] as Row | undefined;
      return row ? mapDefinition(row) : null;
    });
  }

  async updateDefinition(
    id: string,
    tenantId: string,
    data: Partial<WorkflowDefinitionEntity>,
    expectedVersion?: number,
  ): Promise<WorkflowDefinitionEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `UPDATE workflow_definitions
            SET name = COALESCE($3, name),
                entity_type = COALESCE($4, entity_type),
                description = CASE WHEN $5::boolean THEN $6 ELSE description END,
                states = COALESCE($7::jsonb, states),
                transitions = COALESCE($8::jsonb, transitions),
                escalation_rules = CASE WHEN $9::boolean THEN $10::jsonb ELSE escalation_rules END,
                version = COALESCE($11::int, version)
          WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
            AND ($12::int IS NULL OR version = $12)
          RETURNING *`,
        [
          id,
          tenantId,
          data.name ?? null,
          data.entityType ?? null,
          data.description !== undefined,
          data.description ?? null,
          data.states ? JSON.stringify(data.states) : null,
          data.transitions ? JSON.stringify(data.transitions) : null,
          data.escalationRules !== undefined,
          jsonOrNull(data.escalationRules),
          data.version ?? null,
          expectedVersion ?? null,
        ],
      );
      const row = res.rows[0] as Row | undefined;
      if (!row) return null;
      // PRC-M462: a structural edit stores the new version's content (same transaction).
      if (data.version !== undefined) await insertVersion(c, row);
      return mapDefinition(row);
    });
  }

  /**
   * PRC-M462: soft delete, refused while ACTIVE instances exist. The row lock
   * (FOR UPDATE) conflicts with createInstance's FOR SHARE, so an instance
   * cannot start on a definition that is being deleted, and the count below
   * (a new statement) sees every instance committed before the lock was taken.
   */
  async deleteDefinition(id: string, tenantId: string): Promise<DeleteDefinitionResult> {
    return this.run(tenantId, async (c) => {
      const locked = await c.query(
        `SELECT id FROM workflow_definitions
          WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
          FOR UPDATE`,
        [id, tenantId],
      );
      if (locked.rows.length === 0) return { deleted: false, reason: 'not_found' };
      const live = await c.query(
        `SELECT COUNT(*)::int AS n FROM workflow_instances
          WHERE tenant_id = $2 AND workflow_definition_id = $1 AND status = 'ACTIVE'`,
        [id, tenantId],
      );
      const liveInstances = Number((live.rows[0] as Row).n);
      if (liveInstances > 0) return { deleted: false, reason: 'live_instances', liveInstances };
      await c.query(
        `UPDATE workflow_definitions SET deleted_at = now() WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
      return { deleted: true };
    });
  }

  async listDefinitions(
    tenantId: string,
    filter: WorkflowDefinitionFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowDefinitionEntity>> {
    return this.run(tenantId, async (c) => {
      const where = equalityClauses([['entity_type', filter.entityType]], 2);
      const total = await c.query(
        `SELECT COUNT(*)::int AS n FROM workflow_definitions
          WHERE tenant_id = $1 AND deleted_at IS NULL ${where.sql}`,
        [tenantId, ...where.values],
      );
      const offsetIdx = 2 + where.values.length;
      const rows = await c.query(
        `SELECT * FROM workflow_definitions WHERE tenant_id = $1 AND deleted_at IS NULL ${where.sql}
          ORDER BY created_at ASC, id LIMIT $${offsetIdx} OFFSET $${offsetIdx + 1}`,
        [
          tenantId,
          ...where.values,
          pagination.pageSize,
          (pagination.page - 1) * pagination.pageSize,
        ],
      );
      return paginate(
        (rows.rows as Row[]).map(mapDefinition),
        Number((total.rows[0] as Row).n),
        pagination,
      );
    });
  }

  // ─── Instances ─────────────────────────────────────────────────────────────

  async createInstance(
    entity: Omit<WorkflowInstanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<WorkflowInstanceEntity> {
    return this.run(entity.tenantId, async (c) => {
      // PRC-M462: FOR SHARE blocks a concurrent deleteDefinition (FOR UPDATE) until
      // this insert commits, and sees its delete if that committed first.
      const definition = await c.query(
        `SELECT version FROM workflow_definitions
          WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
          FOR SHARE`,
        [entity.workflowDefinitionId, entity.tenantId],
      );
      if (definition.rows.length === 0) {
        throw new NotFoundError(
          `Workflow definition with id '${entity.workflowDefinitionId}' not found`,
        );
      }
      try {
        const res = await c.query(
          `INSERT INTO workflow_instances
             (id, tenant_id, workflow_definition_id, definition_version, entity_type, entity_id,
              current_state_id, status, metadata, approvals)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
           RETURNING *`,
          [
            entity.id,
            entity.tenantId,
            entity.workflowDefinitionId,
            // A caller that read no definition pins the current version.
            entity.definitionVersion ?? Number((definition.rows[0] as Row).version),
            entity.entityType,
            entity.entityId,
            entity.currentStateId,
            entity.status,
            jsonOrNull(entity.metadata),
            JSON.stringify(entity.approvals ?? []),
          ],
        );
        return mapInstance(res.rows[0] as Row);
      } catch (error) {
        // PRC-M462: workflow_instances_one_active_uidx (383) lost a concurrent create.
        const pgError = error as { code?: string; constraint?: string };
        if (
          pgError.code === '23505' &&
          pgError.constraint === 'workflow_instances_one_active_uidx'
        ) {
          throw new ConflictError('This entity already has an active instance of this workflow');
        }
        throw error;
      }
    });
  }

  async findInstanceById(id: string, tenantId: string): Promise<WorkflowInstanceEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM workflow_instances WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapInstance(row) : null;
    });
  }

  async updateInstance(
    id: string,
    tenantId: string,
    data: Partial<WorkflowInstanceEntity>,
    expected?: InstanceUpdateGuard,
  ): Promise<WorkflowInstanceEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `UPDATE workflow_instances
            SET workflow_definition_id = COALESCE($3, workflow_definition_id),
                entity_type = COALESCE($4, entity_type),
                entity_id = COALESCE($5, entity_id),
                current_state_id = COALESCE($6, current_state_id),
                status = COALESCE($7, status),
                metadata = CASE WHEN $8::boolean THEN $9::jsonb ELSE metadata END,
                approvals = COALESCE($10::jsonb, approvals)
          WHERE id = $1 AND tenant_id = $2
            AND ($11::text IS NULL OR current_state_id = $11)
            AND ($12::int IS NULL OR jsonb_array_length(approvals) = $12)
          RETURNING *`,
        [
          id,
          tenantId,
          data.workflowDefinitionId ?? null,
          data.entityType ?? null,
          data.entityId ?? null,
          data.currentStateId ?? null,
          data.status ?? null,
          data.metadata !== undefined,
          jsonOrNull(data.metadata),
          data.approvals ? JSON.stringify(data.approvals) : null,
          expected?.currentStateId ?? null,
          expected?.approvalCount ?? null,
        ],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapInstance(row) : null;
    });
  }

  async listInstances(
    tenantId: string,
    filter: WorkflowInstanceFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<WorkflowInstanceEntity>> {
    return this.run(tenantId, async (c) => {
      const where = equalityClauses(
        [
          ['entity_type', filter.entityType],
          ['entity_id', filter.entityId],
          ['status', filter.status],
          ['workflow_definition_id', filter.workflowDefinitionId],
        ],
        2,
      );
      const total = await c.query(
        `SELECT COUNT(*)::int AS n FROM workflow_instances WHERE tenant_id = $1 ${where.sql}`,
        [tenantId, ...where.values],
      );
      const offsetIdx = 2 + where.values.length;
      const rows = await c.query(
        `SELECT * FROM workflow_instances WHERE tenant_id = $1 ${where.sql}
          ORDER BY created_at ASC, id LIMIT $${offsetIdx} OFFSET $${offsetIdx + 1}`,
        [
          tenantId,
          ...where.values,
          pagination.pageSize,
          (pagination.page - 1) * pagination.pageSize,
        ],
      );
      return paginate(
        (rows.rows as Row[]).map(mapInstance),
        Number((total.rows[0] as Row).n),
        pagination,
      );
    });
  }

  // ─── Transition audit ──────────────────────────────────────────────────────

  async createAuditRecord(entity: TransitionAuditEntity): Promise<TransitionAuditEntity> {
    return this.run(entity.tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO workflow_transition_audit
           (id, tenant_id, instance_id, from_state_id, to_state_id, action, actor_id, comments, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          entity.id,
          entity.tenantId,
          entity.instanceId,
          entity.fromStateId,
          entity.toStateId,
          entity.action,
          entity.actorId,
          entity.comments,
          entity.timestamp,
        ],
      );
      return mapAudit(res.rows[0] as Row);
    });
  }

  async getAuditHistory(instanceId: string, tenantId: string): Promise<TransitionAuditEntity[]> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `SELECT * FROM workflow_transition_audit
          WHERE instance_id = $1 AND tenant_id = $2
          ORDER BY occurred_at ASC, id`,
        [instanceId, tenantId],
      );
      return (res.rows as Row[]).map(mapAudit);
    });
  }
}

export class PgCaseRepository extends PgWorkflowBase implements CaseRepository {
  async createCase(entity: Omit<CaseEntity, 'createdAt' | 'updatedAt'>): Promise<CaseEntity> {
    return this.run(entity.tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO workflow_cases
           (id, tenant_id, type, title, description, status, entity_type, entity_id,
            institution_id, area_id, assigned_to, priority, workflow_instance_id,
            attachments, resolution, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb)
         RETURNING *`,
        [
          entity.id,
          entity.tenantId,
          entity.type,
          entity.title,
          entity.description,
          entity.status,
          entity.entityType,
          entity.entityId,
          entity.institutionId,
          entity.areaId,
          entity.assignedTo,
          entity.priority,
          entity.workflowInstanceId,
          JSON.stringify(entity.attachments ?? []),
          jsonOrNull(entity.resolution),
          jsonOrNull(entity.metadata),
        ],
      );
      return mapCase(res.rows[0] as Row);
    });
  }

  async findCaseById(id: string, tenantId: string): Promise<CaseEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(`SELECT * FROM workflow_cases WHERE id = $1 AND tenant_id = $2`, [
        id,
        tenantId,
      ]);
      const row = res.rows[0] as Row | undefined;
      return row ? mapCase(row) : null;
    });
  }

  async updateCase(
    id: string,
    tenantId: string,
    data: Partial<CaseEntity>,
  ): Promise<CaseEntity | null> {
    return this.run(tenantId, async (c) => {
      const res = await c.query(
        `UPDATE workflow_cases
            SET type = COALESCE($3, type),
                title = COALESCE($4, title),
                description = COALESCE($5, description),
                status = COALESCE($6, status),
                entity_type = COALESCE($7, entity_type),
                entity_id = COALESCE($8, entity_id),
                institution_id = CASE WHEN $9::boolean THEN $10 ELSE institution_id END,
                area_id = CASE WHEN $11::boolean THEN $12 ELSE area_id END,
                assigned_to = CASE WHEN $13::boolean THEN $14 ELSE assigned_to END,
                priority = CASE WHEN $15::boolean THEN $16 ELSE priority END,
                workflow_instance_id = CASE WHEN $17::boolean THEN $18::uuid ELSE workflow_instance_id END,
                attachments = COALESCE($19::jsonb, attachments),
                resolution = CASE WHEN $20::boolean THEN $21::jsonb ELSE resolution END,
                metadata = CASE WHEN $22::boolean THEN $23::jsonb ELSE metadata END
          WHERE id = $1 AND tenant_id = $2
          RETURNING *`,
        [
          id,
          tenantId,
          data.type ?? null,
          data.title ?? null,
          data.description ?? null,
          data.status ?? null,
          data.entityType ?? null,
          data.entityId ?? null,
          data.institutionId !== undefined,
          data.institutionId ?? null,
          data.areaId !== undefined,
          data.areaId ?? null,
          data.assignedTo !== undefined,
          data.assignedTo ?? null,
          data.priority !== undefined,
          data.priority ?? null,
          data.workflowInstanceId !== undefined,
          data.workflowInstanceId ?? null,
          data.attachments ? JSON.stringify(data.attachments) : null,
          data.resolution !== undefined,
          jsonOrNull(data.resolution),
          data.metadata !== undefined,
          jsonOrNull(data.metadata),
        ],
      );
      const row = res.rows[0] as Row | undefined;
      return row ? mapCase(row) : null;
    });
  }

  async listCases(
    tenantId: string,
    filter: CaseFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<CaseEntity>> {
    return this.run(tenantId, async (c) => {
      const where = equalityClauses(
        [
          ['type', filter.type],
          ['status', filter.status],
          ['entity_type', filter.entityType],
          ['entity_id', filter.entityId],
          ['assigned_to', filter.assignedTo],
          ['institution_id', filter.institutionId],
          ['area_id', filter.areaId],
        ],
        2,
      );
      const scope = caseScopeClause(filter.scope, 2 + where.values.length);
      const total = await c.query(
        `SELECT COUNT(*)::int AS n FROM workflow_cases WHERE tenant_id = $1 ${where.sql} ${scope.sql}`,
        [tenantId, ...where.values, ...scope.values],
      );
      const offsetIdx = 2 + where.values.length + scope.values.length;
      const rows = await c.query(
        `SELECT * FROM workflow_cases WHERE tenant_id = $1 ${where.sql} ${scope.sql}
          ORDER BY created_at ASC, id LIMIT $${offsetIdx} OFFSET $${offsetIdx + 1}`,
        [
          tenantId,
          ...where.values,
          ...scope.values,
          pagination.pageSize,
          (pagination.page - 1) * pagination.pageSize,
        ],
      );
      return paginate(
        (rows.rows as Row[]).map(mapCase),
        Number((total.rows[0] as Row).n),
        pagination,
      );
    });
  }
}
