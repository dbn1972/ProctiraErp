/**
 * PRC-M462 (owner decision 2026-11-21): one active instance per (definition,
 * entity); definition edits create a new version and live instances keep
 * theirs; delete only when no live instances.
 *
 * Runs on the in-memory adapter; workflow-versioning.live.test.ts repeats the
 * rules on Postgres (db/sql/382, 383).
 */
import { ConflictError, NotFoundError, WorkflowStateType } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryWorkflowRepository } from './in-memory-repository.js';
import type { CreateWorkflowDefinitionInput } from './schemas.js';
import { WorkflowService } from './workflow-service.js';

const TENANT_ID = 'tenant-m462';

function approvalDefinition(action = 'approve'): CreateWorkflowDefinitionInput {
  return {
    name: 'Leave approval',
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

describe('PRC-M462 workflow definition versions and live instances', () => {
  let repository: InMemoryWorkflowRepository;
  let service: WorkflowService;

  beforeEach(() => {
    repository = new InMemoryWorkflowRepository();
    service = new WorkflowService(repository);
  });

  const start = (definitionId: string, entityId: string) =>
    service.createInstance(TENANT_ID, {
      workflowDefinitionId: definitionId,
      entityType: 'leave_request',
      entityId,
    });

  it('a structural edit creates the next version; a name edit does not', async () => {
    const def = await service.createDefinition(TENANT_ID, approvalDefinition());
    expect(def.version).toBe(1);
    const renamed = await service.updateDefinition(TENANT_ID, def.id, { name: 'Leave (v1)' });
    expect(renamed.version).toBe(1);
    const edited = await service.updateDefinition(TENANT_ID, def.id, {
      transitions: approvalDefinition('sign_off').transitions,
    });
    expect(edited.version).toBe(2);
  });

  it('a live instance keeps its version after an edit; a new instance runs the new version', async () => {
    const def = await service.createDefinition(TENANT_ID, approvalDefinition());
    const live = await start(def.id, 'leave-1');
    expect(live.definitionVersion).toBe(1);

    await service.updateDefinition(TENANT_ID, def.id, {
      transitions: approvalDefinition('sign_off').transitions,
    });

    const done = await service.transition(TENANT_ID, live.id, {
      action: 'approve',
      actorId: 'mgr-1',
    });
    expect(done.currentStateId).toBe('approved');

    const next = await start(def.id, 'leave-2');
    expect(next.definitionVersion).toBe(2);
    await expect(
      service.transition(TENANT_ID, next.id, { action: 'approve', actorId: 'mgr-1' }),
    ).rejects.toThrow("Transition 'approve' is not allowed");
    const signed = await service.transition(TENANT_ID, next.id, {
      action: 'sign_off',
      actorId: 'mgr-1',
    });
    expect(signed.status).toBe('COMPLETED');
  });

  it('refuses a second ACTIVE instance for the same entity (409); a finished run frees it', async () => {
    const def = await service.createDefinition(TENANT_ID, approvalDefinition());
    const first = await start(def.id, 'leave-1');

    const error = await start(def.id, 'leave-1').catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.statusCode).toBe(409);

    await expect(start(def.id, 'leave-other')).resolves.toMatchObject({ status: 'ACTIVE' });
    await service.transition(TENANT_ID, first.id, { action: 'reject', actorId: 'mgr-1' });
    await expect(start(def.id, 'leave-1')).resolves.toMatchObject({ status: 'ACTIVE' });
  });

  it('refuses delete with a 409 and the count while instances are live, then soft-deletes', async () => {
    const def = await service.createDefinition(TENANT_ID, approvalDefinition());
    const a = await start(def.id, 'leave-1');
    const b = await start(def.id, 'leave-2');

    const error = await service.deleteDefinition(TENANT_ID, def.id).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.message).toContain('2 active instance(s)');
    await expect(service.getDefinition(TENANT_ID, def.id)).resolves.toMatchObject({ id: def.id });

    await service.transition(TENANT_ID, a.id, { action: 'approve', actorId: 'mgr-1' });
    await service.transition(TENANT_ID, b.id, { action: 'reject', actorId: 'mgr-1' });
    await service.deleteDefinition(TENANT_ID, def.id);

    await expect(service.getDefinition(TENANT_ID, def.id)).rejects.toBeInstanceOf(NotFoundError);
    const listed = await service.listDefinitions(TENANT_ID, {}, { page: 1, pageSize: 20 });
    expect(listed.data.map((d) => d.id)).not.toContain(def.id);
    await expect(start(def.id, 'leave-3')).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.deleteDefinition(TENANT_ID, def.id)).rejects.toBeInstanceOf(NotFoundError);
    // Finished instances keep their history and their version's structure.
    await expect(service.getInstance(TENANT_ID, a.id)).resolves.toMatchObject({
      status: 'COMPLETED',
      definitionVersion: 1,
    });
    await expect(repository.findDefinitionById(def.id, TENANT_ID, 1)).resolves.toMatchObject({
      version: 1,
    });
  });

  it('a structural edit from a stale read is a 409, not a lost update', async () => {
    const def = await service.createDefinition(TENANT_ID, approvalDefinition());
    await service.updateDefinition(TENANT_ID, def.id, {
      transitions: approvalDefinition('sign_off').transitions,
    });
    // The repository write is a compare-and-set on the version read.
    await expect(
      repository.updateDefinition(def.id, TENANT_ID, { version: 2 }, 1),
    ).resolves.toBeNull();

    // The service turns a lost compare-and-set on an existing definition into a 409.
    class StaleRepository extends InMemoryWorkflowRepository {
      override async updateDefinition() {
        return null;
      }
    }
    const stale = new StaleRepository();
    const staleService = new WorkflowService(stale);
    const created = await staleService.createDefinition(TENANT_ID, approvalDefinition());
    await expect(
      staleService.updateDefinition(TENANT_ID, created.id, {
        transitions: approvalDefinition('sign_off').transitions,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
