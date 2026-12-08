/**
 * AI test program t14 (mutation testing): kills surviving mutants in the
 * delegated-permission ceiling (PRC-L170). One covering permission is enough
 * (the actor need not hold every permission that matches), and the error
 * lists each over-grant as a `permissions` field error.
 */
import { ValidationError } from '@proctira/common';
import { describe, expect, it } from 'vitest';

import { assertWithinPermissionCeiling, permissionCovers } from './permission-ceiling.js';
import type { PermissionRef } from './roles-repository.js';

describe('t14 permission ceiling', () => {
  it('is covered when any one actor permission covers the needed one', () => {
    const actor: PermissionRef[] = [
      { resource: 'library', action: 'read' },
      { resource: 'student', action: 'read' },
    ];
    expect(permissionCovers(actor, { resource: 'student', action: 'read' })).toBe(true);
    expect(() =>
      assertWithinPermissionCeiling(actor, [{ resource: 'student', action: 'read' }]),
    ).not.toThrow();
  });

  it('reports every over-grant as a permissions field error with the context label', () => {
    let error: unknown;
    try {
      assertWithinPermissionCeiling(
        [{ resource: 'student', action: 'read' }],
        [
          { resource: 'student', action: 'delete' },
          { resource: 'fees', action: 'read' },
        ],
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toBe(
      'Cannot grant permissions beyond your own (role)',
    );
    expect((error as ValidationError & { errors: unknown[] }).errors).toEqual([
      {
        field: 'permissions',
        rule: 'permission_ceiling',
        message: "You do not hold 'student:delete' and cannot grant it",
      },
      {
        field: 'permissions',
        rule: 'permission_ceiling',
        message: "You do not hold 'fees:read' and cannot grant it",
      },
    ]);
  });
});
