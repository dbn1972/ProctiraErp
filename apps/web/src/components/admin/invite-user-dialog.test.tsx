/**
 * D-ULG-01 (E4R3-N1): when the directory row is added but the invite email is not accepted,
 * the Invite dialog closes and the Users page keeps a notice that names the address and says
 * the email was not sent. A refused directory add (`error`) keeps the dialog open.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
const inviteUserAction = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock('@/app/(dashboard)/admin/actions', () => ({
  createRoleAction: vi.fn(),
  deleteRoleAction: vi.fn(),
  inviteUserAction,
  saveTenantSettingsAction: vi.fn(),
  setUserRolesAction: vi.fn(),
  setUserStatusAction: vi.fn(),
  updateRoleAction: vi.fn(),
}));
import { InviteUserDialog } from './admin-console-controls';
const EMAIL = 'new.teacher@school.test';
const NOT_SENT = `Added ${EMAIL} to the users list, but the invite email could not be sent.`;
async function submitInvite() {
  fireEvent.click(screen.getByTestId('invite-user'));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('E-mail'), { target: { value: EMAIL } });
  fireEvent.change(within(dialog).getByLabelText('Full name'), {
    target: { value: 'New Teacher' },
  });
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: /send invite/i }));
  });
}
beforeEach(() => {
  inviteUserAction.mockReset();
  refresh.mockReset();
});
describe('InviteUserDialog outcome notices (D-ULG-01)', () => {
  it('added but not emailed: closes the dialog, refreshes, and keeps a page notice', async () => {
    inviteUserAction.mockResolvedValue({ status: 'warning', message: NOT_SENT });
    render(<InviteUserDialog roles={[]} />);
    await submitInvite();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(refresh).toHaveBeenCalled();
    const notice = screen.getByTestId('invite-user-notice');
    expect(notice).toBeVisible();
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveTextContent(NOT_SENT);
    // The notice stays until the admin dismisses it.
    fireEvent.click(within(notice).getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByTestId('invite-user-notice')).not.toBeInTheDocument();
  });
  it('refused directory add: the dialog stays open with the error and no page notice', async () => {
    inviteUserAction.mockResolvedValue({ status: 'error', message: 'Could not invite user' });
    render(<InviteUserDialog roles={[]} />);
    await submitInvite();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Could not invite user');
    expect(screen.queryByTestId('invite-user-notice')).not.toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
  });
  it('emailed: closes the dialog without a page notice', async () => {
    inviteUserAction.mockResolvedValue({ status: 'success', message: `Invited ${EMAIL}` });
    render(<InviteUserDialog roles={[]} />);
    await submitInvite();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByTestId('invite-user-notice')).not.toBeInTheDocument();
  });
});
