'use server';

/**
 * Server Actions for workflow definition create + approval decisions.
 */
import { revalidatePath } from 'next/cache';

import { genericActionErrorMessage } from '@/lib/api/action-error';
import { isValidIdempotencyKey } from '@/lib/sync/idempotencyKey';
import {
  workflowDecisionSchema,
  workflowDefinitionInputSchema,
} from '@/lib/validation/action-input-schema';
import {
  createWorkflowDefinition,
  decideWorkflowApproval,
  type CreateWorkflowDefinitionInput,
} from '@/lib/api/workflows';

export interface WorkflowActionState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  definitionId?: string;
}

export async function createWorkflowDefinitionAction(
  input: CreateWorkflowDefinitionInput,
  options?: { idempotencyKey?: string },
): Promise<WorkflowActionState> {
  const parsed = workflowDefinitionInputSchema.safeParse(input);
  if (!parsed.success) {
    return { status: 'error', message: parsed.error.issues[0]?.message ?? 'Invalid definition' };
  }
  // PRC-L251: the form's Idempotency-Key (UUID v4) is forwarded to the gateway.
  const idempotencyKey = options?.idempotencyKey;
  if (idempotencyKey !== undefined && !isValidIdempotencyKey(idempotencyKey)) {
    return { status: 'error', message: 'Invalid idempotency key' };
  }
  try {
    const definition = await createWorkflowDefinition(parsed.data, { idempotencyKey });
    revalidatePath('/workflows');
    revalidatePath(`/workflows/definitions/${definition.id}`);
    return {
      status: 'success',
      message: 'Definition created.',
      definitionId: definition.id,
    };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, 'Failed to create definition'),
    };
  }
}

export async function decideWorkflowApprovalAction(
  approvalId: string,
  decision: 'approve' | 'reject',
): Promise<WorkflowActionState> {
  if (!workflowDecisionSchema.safeParse({ approvalId, decision }).success) {
    return { status: 'error', message: 'Invalid approval decision.' };
  }
  try {
    await decideWorkflowApproval(approvalId, decision);
    revalidatePath('/workflows/approvals');
    revalidatePath('/workflows/instances');
    return {
      status: 'success',
      message: decision === 'approve' ? 'Approved.' : 'Rejected.',
    };
  } catch (error) {
    return {
      status: 'error',
      message: genericActionErrorMessage(error, `Failed to ${decision} approval`),
    };
  }
}
