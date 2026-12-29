/** PRC-M117: `?tab=` (used by post-save redirects) selects the initial profile tab. */
export const PROFILE_TABS = [
  'overview',
  'assignments',
  'appraisals',
  'training',
  'statutory',
] as const;
export type ProfileTab = (typeof PROFILE_TABS)[number];
export function resolveProfileTab(tab: unknown): ProfileTab {
  return typeof tab === 'string' && (PROFILE_TABS as readonly string[]).includes(tab)
    ? (tab as ProfileTab)
    : 'overview';
}

/**
 * PR-B6: roles that may edit statutory profiles and tax declarations (the staff action
 * payroll.config.write). A UI hint only: the API enforces the same list.
 */
const STATUTORY_EDIT_ROLES = new Set([
  'hr_officer',
  'staff_admin',
  'admin',
  'super-admin',
  'super_admin',
  'system_admin',
  'system-admin',
  'principal',
  'school_admin',
  'school-admin',
]);
export function canEditStatutory(
  roles: ReadonlyArray<{ roleId?: string; roleName?: string }>,
): boolean {
  return roles.some((r) =>
    STATUTORY_EDIT_ROLES.has(String(r.roleId ?? r.roleName ?? '').toLowerCase()),
  );
}

/** Tax year ('2026-27') of a date; April starts the year. */
export function currentTaxYear(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const start = now.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
