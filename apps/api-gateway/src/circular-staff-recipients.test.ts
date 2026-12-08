/**
 * PRC-M190: the gateway StaffRecipientPort reads the real tenant roles directory, so a
 * circular to `teacher` reaches the tenant's ACTIVE teachers and nobody else.
 */
import { expandStaffRoleAudience } from '@proctira/backend-communication';
import { InMemoryRolesRepository } from '@proctira/backend-tenant';
import { describe, expect, it } from 'vitest';
import { createStaffRecipientPort } from './circular-staff-recipients.js';
import { builtInRoleSeed } from './tenant-admin-plugin.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

async function rowId(repo: InMemoryRolesRepository, tenantId: string, roleId: string) {
  const role = (await repo.listRoles(tenantId)).find((r) => r.roleId === roleId);
  if (!role) throw new Error(`missing role ${roleId}`);
  return role.id;
}

describe('createStaffRecipientPort (PRC-M190)', () => {
  it('expands a built-in staff role to the in-tenant ACTIVE members only', async () => {
    const repo = new InMemoryRolesRepository(builtInRoleSeed());
    const teacherA = await rowId(repo, TENANT_A, 'teacher');
    const teacherB = await rowId(repo, TENANT_B, 'teacher');
    const user = (id: string, tenantId: string, roleIds: string[], status = 'ACTIVE') =>
      repo.upsertUser({
        id,
        tenantId,
        email: `${id}@example.org`,
        displayName: id,
        roleIds,
        status: status as 'ACTIVE' | 'SUSPENDED' | 'INVITED',
      });
    await user('a-active', TENANT_A, [teacherA]);
    await user('a-suspended', TENANT_A, [teacherA], 'SUSPENDED');
    await user('b-active', TENANT_B, [teacherB]);

    const ids = await expandStaffRoleAudience(
      TENANT_A,
      ['teacher'],
      createStaffRecipientPort(repo),
      5000,
    );
    expect(ids).toEqual(['a-active']);
  });
});
