/**
 * PRC-M638: escalation follows the definition and is safe.
 *
 * - A timer from an earlier visit to the same state is stale and is skipped.
 * - A partial approval in a multi-approver state is not a re-entry, so the timer still fires.
 * - A timer whose rule is not in the instance's definition version is skipped.
 * - PRC-M462: removing a rule creates a new version; an instance running the earlier
 *   version keeps that version's rules and still escalates.
 * - The escalation update is guarded, so a concurrent transition wins and the
 *   escalation is skipped (no clobbered state, no orphan audit row).
 * - After escalating, the target state's own escalation rule is scheduled (chained).
 * - DR39: a rule without durationMinutes escalates after 48 hours.
 */
import { WorkflowStateType } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_ESCALATION_MINUTES,
  EscalationService,
  InMemoryEscalationPublisher,
} from './escalation-service.js';
import { InMemoryWorkflowRepository } from './in-memory-repository.js';
import type { CreateWorkflowDefinitionInput } from './schemas.js';
import type { WorkflowInstanceEntity } from './workflow-repository.js';
import { WorkflowService } from './workflow-service.js';

const TENANT_ID = 'tenant-escalation-safety';

/** Lets a test run a concurrent write between the escalation's read and its update. */
class RacingRepository extends InMemoryWorkflowRepository {
  afterNextRead: (() => Promise<void>) | null = null;

  override async findInstanceById(
    id: string,
    tenantId: string,
  ): Promise<WorkflowInstanceEntity | null> {
    const found = await super.findInstanceById(id, tenantId);
    const hook = this.afterNextRead;
    if (hook) {
      this.afterNextRead = null;
      await hook();
    }
    return found;
  }
}

function definition(): CreateWorkflowDefinitionInput {
  const role = (id: string) => ({ assigneeType: 'role' as const, assigneeId: id });
  return {
    name: 'Leave with escalation',
    entityType: 'leave_request',
    states: [
      { id: 'submitted', name: 'Submitted', type: WorkflowStateType.INITIAL, ...role('staff') },
      { id: 'pending', name: 'Pending', type: WorkflowStateType.INTERMEDIATE, ...role('manager') },
      { id: 'level2', name: 'Level 2', type: WorkflowStateType.INTERMEDIATE, ...role('director') },
      { id: 'level3', name: 'Level 3', type: WorkflowStateType.INTERMEDIATE, ...role('principal') },
      { id: 'approved', name: 'Approved', type: WorkflowStateType.FINAL, ...role('manager') },
    ],
    transitions: [
      { id: 't1', fromStateId: 'submitted', toStateId: 'pending', action: 'submit' },
      { id: 't2', fromStateId: 'pending', toStateId: 'submitted', action: 'return' },
      { id: 't3', fromStateId: 'pending', toStateId: 'approved', action: 'approve' },
      { id: 't4', fromStateId: 'level2', toStateId: 'approved', action: 'approve' },
      { id: 't5', fromStateId: 'level3', toStateId: 'approved', action: 'approve' },
    ],
    escalationRules: [
      { stateId: 'pending', durationMinutes: 60, escalateToStateId: 'level2' },
      { stateId: 'level2', durationMinutes: 30, escalateToStateId: 'level3' },
    ],
  };
}

describe('PRC-M638 escalation safety', () => {
  let repository: RacingRepository;
  let publisher: InMemoryEscalationPublisher;
  let escalation: EscalationService;
  let workflow: WorkflowService;

  beforeEach(() => {
    repository = new RacingRepository();
    publisher = new InMemoryEscalationPublisher();
    escalation = new EscalationService(repository, publisher);
    workflow = new WorkflowService(repository);
    workflow.setEscalationService(escalation);
  });

  async function pendingInstance() {
    const def = await workflow.createDefinition(TENANT_ID, definition());
    const instance = await workflow.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-1',
    });
    await workflow.transition(TENANT_ID, instance.id, { action: 'submit', actorId: 'staff-1' });
    return { def, instance };
  }

  const lastTaskFor = (stateId: string) =>
    [...publisher.publishedTasks].reverse().find((t) => t.payload.stateId === stateId)!;

  it('skips a stale timer from an earlier visit to the same state', async () => {
    const { instance } = await pendingInstance();
    const staleTimer = lastTaskFor('pending').payload;
    // Leave and re-enter 'pending'; the first timer must not fire early.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await workflow.transition(TENANT_ID, instance.id, { action: 'return', actorId: 'mgr-1' });
    await workflow.transition(TENANT_ID, instance.id, { action: 'submit', actorId: 'staff-2' });

    await expect(escalation.processEscalation(staleTimer)).resolves.toBe(false);
    expect((await workflow.getInstance(TENANT_ID, instance.id)).currentStateId).toBe('pending');

    const freshTimer = lastTaskFor('pending').payload;
    await expect(escalation.processEscalation(freshTimer)).resolves.toBe(true);
  });

  it('still fires after a partial approval in a state that needs two approvals', async () => {
    const input = definition();
    input.transitions = input.transitions.map((t) =>
      t.id === 't3' ? { ...t, requiredApprovals: 2 } : t,
    );
    const def = await workflow.createDefinition(TENANT_ID, input);
    const instance = await workflow.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-3',
    });
    await workflow.transition(TENANT_ID, instance.id, { action: 'submit', actorId: 'staff-1' });
    const timer = lastTaskFor('pending').payload;
    // One of two approvals: the instance stays in 'pending' and writes a same-state audit row.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await workflow.transition(TENANT_ID, instance.id, { action: 'approve', actorId: 'mgr-1' });
    expect((await workflow.getInstance(TENANT_ID, instance.id)).currentStateId).toBe('pending');

    await expect(escalation.processEscalation(timer)).resolves.toBe(true);
    expect((await workflow.getInstance(TENANT_ID, instance.id)).currentStateId).toBe('level2');
  });

  it("skips a timer whose rule is not in the instance's definition version", async () => {
    const { instance } = await pendingInstance();
    const timer = lastTaskFor('pending').payload;
    await expect(
      escalation.processEscalation({ ...timer, escalateToStateId: 'level3' }),
    ).resolves.toBe(false);
    expect((await workflow.getInstance(TENANT_ID, instance.id)).currentStateId).toBe('pending');
  });

  it('PRC-M462: a rule removed in a later version still escalates an instance on the earlier version', async () => {
    const { def, instance } = await pendingInstance();
    const timer = lastTaskFor('pending').payload;
    const edited = await workflow.updateDefinition(TENANT_ID, def.id, { escalationRules: [] });
    expect(edited.version).toBe(2);
    expect((await workflow.getInstance(TENANT_ID, instance.id)).definitionVersion).toBe(1);
    await expect(escalation.processEscalation(timer)).resolves.toBe(true);
    expect((await workflow.getInstance(TENANT_ID, instance.id)).currentStateId).toBe('level2');
  });

  it('loses to a concurrent transition instead of clobbering it', async () => {
    const { instance } = await pendingInstance();
    const timer = lastTaskFor('pending').payload;
    repository.afterNextRead = async () => {
      await workflow.transition(TENANT_ID, instance.id, { action: 'approve', actorId: 'mgr-1' });
    };

    await expect(escalation.processEscalation(timer)).resolves.toBe(false);
    const after = await workflow.getInstance(TENANT_ID, instance.id);
    expect(after.currentStateId).toBe('approved');
    const audit = await workflow.getAuditHistory(TENANT_ID, instance.id);
    expect(audit.some((a) => a.action === 'escalate')).toBe(false);
    expect(publisher.publishedNotifications).toHaveLength(0);
  });

  it('schedules the escalated state’s own rule (chained escalation)', async () => {
    await pendingInstance();
    const timer = lastTaskFor('pending').payload;
    await expect(escalation.processEscalation(timer)).resolves.toBe(true);

    const chained = lastTaskFor('level2');
    expect(chained.payload.escalateToStateId).toBe('level3');
    expect(chained.options.delay).toBe(30 * 60 * 1000);
  });

  it('DR39: a rule without durationMinutes escalates after 48 hours', async () => {
    const input = definition();
    input.escalationRules = [{ stateId: 'pending', escalateToStateId: 'level2' }];
    const def = await workflow.createDefinition(TENANT_ID, input);
    expect(def.escalationRules?.[0]?.durationMinutes).toBe(DEFAULT_ESCALATION_MINUTES);
    expect(DEFAULT_ESCALATION_MINUTES).toBe(48 * 60);

    const instance = await workflow.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-2',
    });
    await workflow.transition(TENANT_ID, instance.id, { action: 'submit', actorId: 'staff-1' });
    expect(lastTaskFor('pending').options.delay).toBe(48 * 60 * 60 * 1000);
  });
});
