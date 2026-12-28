/**
 * PRC-M462 (owner decision 2026-11-21) — live Postgres proof for db/sql/382
 * (definition versions, soft delete) and 383 (one ACTIVE instance per
 * definition and entity).
 *
 * Before (RED, origin/main): a definition edit rewrote states/transitions in
 * place, so a live instance was judged against the new graph; two ACTIVE
 * instances of one definition could run for the same entity; DELETE removed a
 * definition even with live instances, or failed on the FK.
 * After (GREEN): edits create versions and live instances keep theirs; the
 * partial unique index refuses a second ACTIVE instance even when the service
 * pre-check is bypassed or two creates race; delete is a 409 with the count
 * while instances are live, then a soft delete; the runtime role cannot rewrite
 * a stored version.
 *
 * Runs as the runtime role (DATABASE_URL = proctira_app, NOBYPASSRLS).
 */
import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError, WorkflowStateType } from '@proctira/common';
import { getSharedPgPool, withPgTenant } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { beforeAll, describe, expect, it } from 'vitest';

import { PgWorkflowRepository } from './pg-workflow-repository.js';
import type { CreateWorkflowDefinitionInput } from './schemas.js';
import { WorkflowService } from './workflow-service.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'workflow-versioning.live.test' });
const pool = DATABASE_URL ? getSharedPgPool() : null;

function approvalDefinition(action = 'approve'): CreateWorkflowDefinitionInput {
  return {
    name: 'Leave approval (M462 live)',
    entityType: 'leave_request',
    states: [
      { id: 'submitted', name: 'Submitted', type: WorkflowStateType.INITIAL },
      { id: 'approved', name: 'Approved', type: WorkflowStateType.FINAL },
      { id: 'rejected', name: 'Rejected', type: WorkflowStateType.FINAL },
    ],
    transitions: [
      { id: 't1', fromStateId: 'submitted', toStateId: 'approved', action },
      { id: 't2', fromStateId: 'submitted', toStateId: 'rejected', action: 'reject' },
    ],
  };
}

describe.skipIf(!pool)('PRC-M462 workflow versions and live instances (live Postgres)', () => {
  const tenantId = randomUUID();
  let repository: PgWorkflowRepository;
  let service: WorkflowService;

  beforeAll(async () => {
    await ensurePgTestTenant(pool!, tenantId);
    repository = new PgWorkflowRepository(pool!);
    service = new WorkflowService(repository);
  });

  const start = (definitionId: string, entityId: string) =>
    service.createInstance(tenantId, {
      workflowDefinitionId: definitionId,
      entityType: 'leave_request',
      entityId,
    });

  it('edits create versions; a live instance runs its version, a new one runs the latest', async () => {
    const def = await service.createDefinition(tenantId, approvalDefinition());
    expect(def.version).toBe(1);
    const live = await start(def.id, `leave-${randomUUID()}`);
    expect(live.definitionVersion).toBe(1);

    const edited = await service.updateDefinition(tenantId, def.id, {
      transitions: approvalDefinition('sign_off').transitions,
    });
    expect(edited.version).toBe(2);
    const renamed = await service.updateDefinition(tenantId, def.id, { name: 'Renamed' });
    expect(renamed.version).toBe(2);

    const versions = await withPgTenant(pool!, tenantId, (c) =>
      c.query(
        `SELECT version, transitions->0->>'action' AS action
           FROM workflow_definition_versions
          WHERE tenant_id = $1 AND definition_id = $2 ORDER BY version`,
        [tenantId, def.id],
      ),
    );
    expect(versions.rows).toEqual([
      { version: 1, action: 'approve' },
      { version: 2, action: 'sign_off' },
    ]);

    const done = await service.transition(tenantId, live.id, { action: 'approve', actorId: 'm1' });
    expect(done.status).toBe('COMPLETED');

    const next = await start(def.id, `leave-${randomUUID()}`);
    expect(next.definitionVersion).toBe(2);
    await expect(
      service.transition(tenantId, next.id, { action: 'approve', actorId: 'm1' }),
    ).rejects.toThrow("Transition 'approve' is not allowed");
  });

  it('one ACTIVE instance per (definition, entity): service 409, bypass and race both stopped by 383', async () => {
    const def = await service.createDefinition(tenantId, approvalDefinition());
    const entityId = `leave-${randomUUID()}`;
    const first = await start(def.id, entityId);

    await expect(start(def.id, entityId)).rejects.toBeInstanceOf(ConflictError);

    // Bypassing the service pre-check: the partial unique index still refuses.
    const bypass = repository.createInstance({
      id: randomUUID(),
      tenantId,
      workflowDefinitionId: def.id,
      definitionVersion: 1,
      entityType: 'leave_request',
      entityId,
      currentStateId: 'submitted',
      status: 'ACTIVE',
      metadata: null,
      approvals: [],
    });
    await expect(bypass).rejects.toBeInstanceOf(ConflictError);

    // Two concurrent creates for a fresh entity: exactly one wins.
    const raced = `leave-${randomUUID()}`;
    const results = await Promise.allSettled([start(def.id, raced), start(def.id, raced)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);

    // A finished run frees the entity.
    await service.transition(tenantId, first.id, { action: 'reject', actorId: 'm1' });
    await expect(start(def.id, entityId)).resolves.toMatchObject({ status: 'ACTIVE' });
  });

  it('delete is a 409 with the count while instances are live, then a soft delete', async () => {
    const def = await service.createDefinition(tenantId, approvalDefinition());
    const live = await start(def.id, `leave-${randomUUID()}`);

    const error = await service.deleteDefinition(tenantId, def.id).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.message).toContain('1 active instance(s)');

    await service.transition(tenantId, live.id, { action: 'approve', actorId: 'm1' });
    await service.deleteDefinition(tenantId, def.id);

    await expect(service.getDefinition(tenantId, def.id)).rejects.toBeInstanceOf(NotFoundError);
    const listed = await service.listDefinitions(tenantId, {}, { page: 1, pageSize: 100 });
    expect(listed.data.map((d) => d.id)).not.toContain(def.id);
    await expect(start(def.id, `leave-${randomUUID()}`)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.getInstance(tenantId, live.id)).resolves.toMatchObject({
      status: 'COMPLETED',
      definitionVersion: 1,
    });
    await expect(repository.findDefinitionById(def.id, tenantId, 1)).resolves.toMatchObject({
      version: 1,
    });
    const row = await withPgTenant(pool!, tenantId, (c) =>
      c.query(`SELECT deleted_at FROM workflow_definitions WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        def.id,
      ]),
    );
    expect(row.rows[0]?.deleted_at).not.toBeNull();
  });

  // ─── N-1 on the new schema (docs/operations/migration-deploy-procedure.md) ───
  // The statements below are the previous release's PgWorkflowRepository SQL,
  // verbatim from origin/main before 382: no `version`, no
  // workflow_definition_versions write, no `definition_version`, hard DELETE.
  // N-1 runs them during the rolling update and after an image-only rollback.
  const n1 = {
    createDefinition: (id: string, def: CreateWorkflowDefinitionInput) =>
      withPgTenant(pool!, tenantId, (c) =>
        c.query(
          `INSERT INTO workflow_definitions
             (id, tenant_id, name, entity_type, description, states, transitions, escalation_rules)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)
           RETURNING *`,
          [
            id,
            tenantId,
            def.name,
            def.entityType,
            null,
            JSON.stringify(def.states),
            JSON.stringify(def.transitions),
            null,
          ],
        ),
      ),
    updateDefinition: (
      id: string,
      data: { name?: string; transitions?: CreateWorkflowDefinitionInput['transitions'] },
    ) =>
      withPgTenant(pool!, tenantId, (c) =>
        c.query(
          `UPDATE workflow_definitions
              SET name = COALESCE($3, name),
                  entity_type = COALESCE($4, entity_type),
                  description = CASE WHEN $5::boolean THEN $6 ELSE description END,
                  states = COALESCE($7::jsonb, states),
                  transitions = COALESCE($8::jsonb, transitions),
                  escalation_rules = CASE WHEN $9::boolean THEN $10::jsonb ELSE escalation_rules END
            WHERE id = $1 AND tenant_id = $2
            RETURNING *`,
          [
            id,
            tenantId,
            data.name ?? null,
            null,
            false,
            null,
            null,
            data.transitions ? JSON.stringify(data.transitions) : null,
            false,
            null,
          ],
        ),
      ),
    deleteDefinition: (id: string) =>
      withPgTenant(pool!, tenantId, (c) =>
        c.query(`DELETE FROM workflow_definitions WHERE id = $1 AND tenant_id = $2`, [
          id,
          tenantId,
        ]),
      ),
    createInstance: (definitionId: string, entityId: string) =>
      withPgTenant(pool!, tenantId, (c) =>
        c.query(
          `INSERT INTO workflow_instances
             (id, tenant_id, workflow_definition_id, entity_type, entity_id,
              current_state_id, status, metadata, approvals)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)
           RETURNING *`,
          [
            randomUUID(),
            tenantId,
            definitionId,
            'leave_request',
            entityId,
            'submitted',
            'ACTIVE',
            null,
            '[]',
          ],
        ),
      ),
  };

  const storedVersions = (definitionId: string) =>
    withPgTenant(pool!, tenantId, (c) =>
      c.query(
        `SELECT version, transitions->0->>'action' AS action
           FROM workflow_definition_versions
          WHERE tenant_id = $1 AND definition_id = $2 ORDER BY version`,
        [tenantId, definitionId],
      ),
    ).then((r) => r.rows);

  it('N-1 create: the definition gets its v1 snapshot and N-1 and N instances start on it', async () => {
    const id = randomUUID();
    await n1.createDefinition(id, approvalDefinition());
    expect(await storedVersions(id)).toEqual([{ version: 1, action: 'approve' }]);

    const n1Instance = await n1.createInstance(id, `leave-${randomUUID()}`);
    expect(n1Instance.rows[0]).toMatchObject({ definition_version: 1 });
    const viaN = await start(id, `leave-${randomUUID()}`);
    expect(viaN.definitionVersion).toBe(1);

    const done = await service.transition(tenantId, String(n1Instance.rows[0].id), {
      action: 'approve',
      actorId: 'm1',
    });
    expect(done.status).toBe('COMPLETED');
  });

  it('N-1 structural PUT bumps the version and snapshots it; a rename does not; new instances pin the latest', async () => {
    const def = await service.createDefinition(tenantId, approvalDefinition());
    const live = await start(def.id, `leave-${randomUUID()}`);

    const edited = await n1.updateDefinition(def.id, {
      transitions: approvalDefinition('sign_off').transitions,
    });
    expect(edited.rows[0]).toMatchObject({ version: 2 });
    await n1.updateDefinition(def.id, { name: 'Renamed by N-1' });
    expect(await storedVersions(def.id)).toEqual([
      { version: 1, action: 'approve' },
      { version: 2, action: 'sign_off' },
    ]);
    await expect(service.getDefinition(tenantId, def.id)).resolves.toMatchObject({ version: 2 });

    const n1Instance = await n1.createInstance(def.id, `leave-${randomUUID()}`);
    expect(n1Instance.rows[0]).toMatchObject({ definition_version: 2 });
    const viaN = await start(def.id, `leave-${randomUUID()}`);
    expect(viaN.definitionVersion).toBe(2);
    await expect(
      service.transition(tenantId, viaN.id, { action: 'sign_off', actorId: 'm1' }),
    ).resolves.toMatchObject({ status: 'COMPLETED' });

    // The instance that started on v1 keeps v1.
    await expect(
      service.transition(tenantId, live.id, { action: 'approve', actorId: 'm1' }),
    ).resolves.toMatchObject({ status: 'COMPLETED', definitionVersion: 1 });
  });

  // Accepted N-1 limit (382 header): the hard DELETE is refused by the versions
  // FK and leaves the definition intact; N can still use and soft-delete it.
  it('N-1 hard delete is refused (23503) and leaves the definition usable; N soft-deletes it', async () => {
    const id = randomUUID();
    await n1.createDefinition(id, approvalDefinition());
    await expect(n1.deleteDefinition(id)).rejects.toMatchObject({
      code: '23503',
      constraint: 'workflow_definition_versions_definition_id_fkey',
    });
    expect(await storedVersions(id)).toEqual([{ version: 1, action: 'approve' }]);

    await n1.createInstance(id, `leave-${randomUUID()}`);
    await expect(n1.deleteDefinition(id)).rejects.toMatchObject({ code: '23503' });

    const unused = (await service.createDefinition(tenantId, approvalDefinition())).id;
    await expect(n1.deleteDefinition(unused)).rejects.toMatchObject({ code: '23503' });
    await service.deleteDefinition(tenantId, unused);
    await expect(service.getDefinition(tenantId, unused)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('the runtime role cannot rewrite or delete a stored version', async () => {
    const def = await service.createDefinition(tenantId, approvalDefinition());
    await expect(
      withPgTenant(pool!, tenantId, (c) =>
        c.query(
          `UPDATE workflow_definition_versions SET transitions = '[]'::jsonb
            WHERE tenant_id = $1 AND definition_id = $2`,
          [tenantId, def.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withPgTenant(pool!, tenantId, (c) =>
        c.query(
          `DELETE FROM workflow_definition_versions WHERE tenant_id = $1 AND definition_id = $2`,
          [tenantId, def.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
