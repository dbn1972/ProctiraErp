/**
 * PRC-M461 (DR49): transition condition evaluator.
 *
 * Conditions are evaluated against the instance metadata. Every condition must
 * hold (AND). A field the metadata does not carry, a type mismatch or a bad
 * operand fails closed (the transition is refused).
 */
import type { WorkflowTransitionInput } from './schemas.js';

export type TransitionCondition = NonNullable<WorkflowTransitionInput['conditions']>[number];

/** Read a dot-separated path; `undefined` when any segment is missing. */
function readField(data: Record<string, unknown>, field: string): unknown {
  let current: unknown = data;
  for (const segment of field.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function holds(condition: TransitionCondition, data: Record<string, unknown>): boolean {
  const actual = readField(data, condition.field);
  if (actual === undefined || actual === null) return false;
  const expected = condition.value;
  switch (condition.operator) {
    case 'eq':
      return isScalar(actual) && isScalar(expected) && actual === expected;
    case 'neq':
      return isScalar(actual) && isScalar(expected) && actual !== expected;
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'lt':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'in':
      return (
        isScalar(actual) && Array.isArray(expected) && expected.some((item) => item === actual)
      );
    default:
      return false;
  }
}

/** True when every condition holds for `metadata` (no conditions → true). */
export function evaluateTransitionConditions(
  conditions: readonly TransitionCondition[] | undefined,
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  if (!conditions || conditions.length === 0) return true;
  if (!metadata) return false;
  return conditions.every((condition) => holds(condition, metadata));
}
