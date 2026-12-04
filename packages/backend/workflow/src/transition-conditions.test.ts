/**
 * PRC-M461 (DR49): transition conditions are enforced. All conditions must hold
 * (AND), and a condition on a field the instance does not carry fails closed.
 * A new instance must use the definition's entity type.
 *
 * Before the fix, `conditions` were stored but never evaluated, and an instance
 * could be created for any entity type against any definition.
 */
import { BusinessRuleError, ValidationError, WorkflowStateType } from '@proctira/common';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryWorkflowRepository } from './in-memory-repository.js';
import type { WorkflowTransitionInput } from './schemas.js';
import { evaluateTransitionConditions } from './transition-conditions.js';
import { WorkflowService } from './workflow-service.js';

const TENANT_ID = 'tenant-conditions';

describe('PRC-M461 evaluateTransitionConditions', () => {
  it('passes with no conditions', () => {
    expect(evaluateTransitionConditions(undefined, { a: 1 })).toBe(true);
    expect(evaluateTransitionConditions([], null)).toBe(true);
  });

  it('applies every operator', () => {
    const data = { amount: 500, kind: 'medical', nested: { level: 2 } };
    expect(
      evaluateTransitionConditions([{ field: 'kind', operator: 'eq', value: 'medical' }], data),
    ).toBe(true);
    expect(
      evaluateTransitionConditions([{ field: 'kind', operator: 'neq', value: 'casual' }], data),
    ).toBe(true);
    expect(
      evaluateTransitionConditions([{ field: 'amount', operator: 'gt', value: 100 }], data),
    ).toBe(true);
    expect(
      evaluateTransitionConditions([{ field: 'amount', operator: 'lt', value: 100 }], data),
    ).toBe(false);
    expect(
      evaluateTransitionConditions(
        [{ field: 'kind', operator: 'in', value: ['medical', 'duty'] }],
        data,
      ),
    ).toBe(true);
    expect(
      evaluateTransitionConditions([{ field: 'nested.level', operator: 'eq', value: 2 }], data),
    ).toBe(true);
  });

  it('is an AND across all conditions', () => {
    const data = { amount: 500, kind: 'medical' };
    expect(
      evaluateTransitionConditions(
        [
          { field: 'amount', operator: 'gt', value: 100 },
          { field: 'kind', operator: 'eq', value: 'casual' },
        ],
        data,
      ),
    ).toBe(false);
  });

  it('fails closed on an unknown field, a type mismatch or a bad operand', () => {
    expect(
      evaluateTransitionConditions([{ field: 'missing', operator: 'neq', value: 'x' }], {}),
    ).toBe(false);
    expect(
      evaluateTransitionConditions([{ field: 'amount', operator: 'gt', value: 1 }], {
        amount: '9',
      }),
    ).toBe(false);
    expect(
      evaluateTransitionConditions([{ field: 'kind', operator: 'in', value: 'medical' }], {
        kind: 'medical',
      }),
    ).toBe(false);
    expect(
      evaluateTransitionConditions([{ field: 'kind', operator: 'eq', value: 'x' }], null),
    ).toBe(false);
  });
});

describe('PRC-M461 WorkflowService enforcement', () => {
  let service: WorkflowService;

  beforeEach(() => {
    service = new WorkflowService(new InMemoryWorkflowRepository());
  });

  async function definitionWith(transition: Partial<WorkflowTransitionInput>) {
    return service.createDefinition(TENANT_ID, {
      name: 'Leave',
      entityType: 'leave_request',
      states: [
        {
          id: 'new',
          name: 'New',
          type: WorkflowStateType.INITIAL,
          assigneeType: 'role',
          assigneeId: 'hr',
        },
        {
          id: 'done',
          name: 'Done',
          type: WorkflowStateType.FINAL,
          assigneeType: 'role',
          assigneeId: 'hr',
        },
      ],
      transitions: [
        { id: 't1', fromStateId: 'new', toStateId: 'done', action: 'approve', ...transition },
      ],
    });
  }

  it('refuses a transition whose conditions do not hold, and allows it when they do', async () => {
    const def = await definitionWith({
      conditions: [{ field: 'days', operator: 'lt', value: 5 }],
    });
    const long = await service.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-1',
      metadata: { days: 9 },
    });
    await expect(
      service.transition(TENANT_ID, long.id, { action: 'approve', actorId: 'hr-1' }),
    ).rejects.toThrow(BusinessRuleError);
    expect((await service.getInstance(TENANT_ID, long.id)).currentStateId).toBe('new');

    const short = await service.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-2',
      metadata: { days: 2 },
    });
    const moved = await service.transition(TENANT_ID, short.id, {
      action: 'approve',
      actorId: 'hr-1',
    });
    expect(moved.currentStateId).toBe('done');
  });

  it('refuses a conditional transition when the instance has no metadata', async () => {
    const def = await definitionWith({
      conditions: [{ field: 'days', operator: 'lt', value: 5 }],
    });
    const bare = await service.createInstance(TENANT_ID, {
      workflowDefinitionId: def.id,
      entityType: 'leave_request',
      entityId: 'leave-3',
    });
    await expect(
      service.transition(TENANT_ID, bare.id, { action: 'approve', actorId: 'hr-1' }),
    ).rejects.toThrow(BusinessRuleError);
  });

  it('refuses an instance whose entity type differs from the definition', async () => {
    const def = await definitionWith({});
    await expect(
      service.createInstance(TENANT_ID, {
        workflowDefinitionId: def.id,
        entityType: 'student_transfer',
        entityId: 'x',
      }),
    ).rejects.toThrow(ValidationError);
  });
});
