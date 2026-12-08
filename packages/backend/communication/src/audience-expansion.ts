/**
 * PRC-M190 (topic 14 + DR42): circular `roles` audiences expand to real staff recipients.
 *
 * - `audienceIds` are in-tenant role identifiers (`RoleEntity.roleId`, e.g. `teacher`).
 * - A built-in staff role reaches every ACTIVE user holding it (all pages).
 * - A custom (non-built-in) role is staff-only (DR42): it reaches only members who also
 *   hold a built-in staff role. Guardians and students are never reached through a role.
 * - Built-in guardian/parent/student/applicant/platform roles, and any id that is not a
 *   role of this tenant, are not expanded here: the send is refused with 422
 *   AUDIENCE_NOT_EXPANDABLE and no delivery row is written. Guardian/student audiences need
 *   the custody-checked student-bound rule (not in this module).
 * - More than `maxRecipients` distinct users: 422 AUDIENCE_TOO_LARGE.
 */
import { AppError } from '@proctira/common';

/** Built-in roles whose members are not school staff. */
export const NON_STAFF_BUILT_IN_ROLE_IDS: ReadonlySet<string> = new Set([
  'guardian',
  'parent',
  'student',
  'applicant',
  'platform_admin',
]);

export interface StaffRoleRef {
  /** Row id (what `UserRef.roleIds` holds). */
  id: string;
  /** Stable role identifier (what circular `audienceIds` hold). */
  roleId: string;
  builtIn: boolean;
}

export interface StaffUserRef {
  id: string;
  /** Role row ids assigned to the user. */
  roleIds: string[];
}

/** Structural port over the tenant roles directory (composed by api-gateway). */
export interface StaffRecipientPort {
  listRoles(tenantId: string): Promise<StaffRoleRef[]>;
  /** One page of ACTIVE users holding the role row `roleRowId`. */
  listActiveUsersWithRole(
    tenantId: string,
    roleRowId: string,
    page: number,
    pageSize: number,
  ): Promise<{ data: StaffUserRef[]; total: number }>;
}

export const AUDIENCE_NOT_EXPANDABLE = 'AUDIENCE_NOT_EXPANDABLE';
export const AUDIENCE_TOO_LARGE = 'AUDIENCE_TOO_LARGE';

const PAGE_SIZE = 200;

export async function expandStaffRoleAudience(
  tenantId: string,
  audienceIds: readonly string[],
  port: StaffRecipientPort,
  maxRecipients: number,
): Promise<string[]> {
  const wanted = [...new Set(audienceIds)];
  if (wanted.length === 0) {
    throw new AppError('A roles audience needs at least one role', AUDIENCE_NOT_EXPANDABLE, 422);
  }
  const roles = await port.listRoles(tenantId);
  const byRoleId = new Map(roles.map((role) => [role.roleId, role]));
  const staffRowIds = new Set(
    roles.filter((r) => r.builtIn && !NON_STAFF_BUILT_IN_ROLE_IDS.has(r.roleId)).map((r) => r.id),
  );
  const targets: StaffRoleRef[] = [];
  for (const roleId of wanted) {
    const role = byRoleId.get(roleId);
    if (!role || (role.builtIn && NON_STAFF_BUILT_IN_ROLE_IDS.has(role.roleId))) {
      throw new AppError(
        'This audience cannot be expanded to recipients; address it to staff roles or list the recipients',
        AUDIENCE_NOT_EXPANDABLE,
        422,
      );
    }
    targets.push(role);
  }
  const recipients = new Set<string>();
  for (const role of targets) {
    for (let page = 1; ; page += 1) {
      const result = await port.listActiveUsersWithRole(tenantId, role.id, page, PAGE_SIZE);
      for (const user of result.data) {
        // DR42: a custom role reaches only members who also hold a built-in staff role.
        if (!role.builtIn && !user.roleIds.some((id) => staffRowIds.has(id))) continue;
        recipients.add(user.id);
      }
      if (recipients.size > maxRecipients) {
        throw new AppError(
          `The audience exceeds ${maxRecipients} recipients`,
          AUDIENCE_TOO_LARGE,
          422,
        );
      }
      if (result.data.length < PAGE_SIZE || page * PAGE_SIZE >= result.total) break;
    }
  }
  return [...recipients];
}
