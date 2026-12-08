/**
 * PRC-L257: role/user dialogs reopen from saved state (no stale selection), and the
 * notification rule form validates its fields and keeps channels consistent with the
 * selected template's channel.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('@/lib/api/admin.server', () => ({
  createTenantRole: vi.fn(),
  deleteTenantRole: vi.fn(),
  inviteTenantUser: vi.fn(),
  saveTenantSettings: vi.fn(),
  setTenantUserRoles: vi.fn(),
  setTenantUserStatus: vi.fn(),
  updateTenantRole: vi.fn(),
}));
const createNotificationRule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/notifications-rules.server', () => ({
  createNotificationRule,
  deleteNotificationRule: vi.fn(),
  updateNotificationRule: vi.fn(),
}));

import { RoleEditorDialog, UserRowActions } from './admin-console-controls';
import { CreateNotificationRuleDialog } from './notification-rules-controls';
import type { TenantRole, TenantUser } from '@/lib/api/admin.server';
import type { NotificationTemplate } from '@/lib/api/notifications-rules.server';

const role = (id: string, name: string): TenantRole => ({
  id,
  name,
  description: null,
  builtIn: false,
  permissions: [{ resource: 'students', action: 'read' }],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});
const ROLES = [role('r-teacher', 'Teacher'), role('r-clerk', 'Clerk')];
const USER: TenantUser = {
  id: 'u1',
  email: 'teacher@example.org',
  displayName: 'Asha Rao',
  status: 'ACTIVE',
  roleIds: ['r-teacher'],
};

function checkbox(name: string): HTMLElement {
  return within(screen.getByRole('dialog')).getByRole('checkbox', { name });
}

describe('admin dialogs reopen without stale selection (PRC-L257)', () => {
  it('user roles dialog reopens from the saved roles after a cancelled edit', () => {
    render(<UserRowActions user={USER} roles={ROLES} />);
    fireEvent.click(screen.getByTestId(`edit-user-${USER.email}`));
    fireEvent.click(checkbox('Clerk'));
    fireEvent.click(checkbox('Teacher'));
    expect(checkbox('Clerk')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByTestId(`edit-user-${USER.email}`));
    expect(checkbox('Clerk')).toHaveAttribute('aria-checked', 'false');
    expect(checkbox('Teacher')).toHaveAttribute('aria-checked', 'true');
  });

  it('role editor reopens from the saved permissions after a cancelled edit', () => {
    const catalog = [
      { resource: 'students', action: 'read' as const },
      { resource: 'students', action: 'update' as const },
    ];
    render(<RoleEditorDialog catalog={catalog} role={ROLES[0]} />);
    fireEvent.click(screen.getByTestId('edit-role-Teacher'));
    fireEvent.click(checkbox('students:update'));
    expect(checkbox('students:update')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByTestId('edit-role-Teacher'));
    expect(checkbox('students:update')).toHaveAttribute('aria-checked', 'false');
    expect(checkbox('students:read')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('notification rule form validation (PRC-L257)', () => {
  const TEMPLATES: NotificationTemplate[] = [
    { id: '7d1c3a52-5b8e-4f0a-9c2d-1e6f4b8a9c01', name: 'Absence email', channel: 'email' },
  ] as NotificationTemplate[];

  it('channels follow the template channel; other channels are disabled', () => {
    render(<CreateNotificationRuleDialog templates={TEMPLATES} />);
    fireEvent.click(screen.getByTestId('create-notification-rule'));
    expect(screen.getByTestId('rule-channel-email')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('rule-channel-in_app')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('rule-channel-in_app')).toBeDisabled();
    expect(screen.getByTestId('rule-channel-push')).toBeDisabled();
  });

  it('an empty name is reported on the field and nothing is sent', () => {
    render(<CreateNotificationRuleDialog templates={TEMPLATES} />);
    fireEvent.click(screen.getByTestId('create-notification-rule'));
    fireEvent.change(screen.getByTestId('rule-entity-input'), { target: { value: '  ' } });
    fireEvent.click(screen.getByTestId('rule-create-submit'));
    expect(screen.getByTestId('rule-name-error')).toHaveTextContent('Name is required');
    expect(screen.getByTestId('rule-entity-error')).toHaveTextContent('Entity type is required');
    expect(screen.getByTestId('rule-name-input')).toHaveAttribute('aria-invalid', 'true');
    expect(createNotificationRule).not.toHaveBeenCalled();
  });
});
