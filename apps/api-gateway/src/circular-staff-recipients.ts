/**
 * PRC-M190: StaffRecipientPort over the tenant roles directory (the same repository the
 * tenant admin console reads; Postgres when DATABASE_URL, RLS-scoped per tenant).
 * Read-only: it lists roles and ACTIVE users holding a role.
 */
import type { StaffRecipientPort } from '@proctira/backend-communication';
import { createRolesRepository, type RolesRepository } from '@proctira/backend-tenant';

import { builtInRoleSeed } from './tenant-admin-plugin.js';

export function createStaffRecipientPort(
  repository: Pick<RolesRepository, 'listRoles' | 'listUsers'> = createRolesRepository(
    builtInRoleSeed(),
  ).repository,
): StaffRecipientPort {
  return {
    async listRoles(tenantId) {
      const roles = await repository.listRoles(tenantId);
      return roles.map((role) => ({ id: role.id, roleId: role.roleId, builtIn: role.builtIn }));
    },
    async listActiveUsersWithRole(tenantId, roleRowId, page, pageSize) {
      const result = await repository.listUsers(
        tenantId,
        { roleId: roleRowId, status: 'ACTIVE' },
        { page, pageSize },
      );
      return {
        data: result.data.map((user) => ({ id: user.id, roleIds: user.roleIds })),
        total: result.meta.totalItems,
      };
    },
  };
}
