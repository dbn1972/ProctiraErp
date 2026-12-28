/**
 * E4R3-N1: the admin Users screen's "Invite user" sends the invite email. The action adds the
 * directory row (`POST /tenant/users`, no email) and then calls the emailing auth invite route
 * (`POST /tenant/users/invite`, #890 D-UFG-07). B2: that route's answer is the same for a new
 * address and for one with an account in another tenant; the action reads only `emailSent` and
 * shows fixed text, so its result cannot tell those cases apart either.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayFetch = vi.hoisted(() => vi.fn());
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/gateway', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api/gateway');
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetch(...args) };
});

import { GatewayError } from '@/lib/api/gateway';
import { inviteUserAction } from './actions';

const INPUT = { email: 'new.teacher@school.test', displayName: 'New Teacher', roleIds: ['r-1'] };
const DIRECTORY_ROW = {
  id: 'u-1',
  email: INPUT.email,
  displayName: INPUT.displayName,
  status: 'INVITED',
  roleIds: ['r-1'],
};

/** An invite-route answer; only the per-invite fields differ between calls (B2). */
function inviteAnswer(n: number, emailSent = true) {
  return {
    ok: true,
    status: 201,
    data: {
      id: `00000000-0000-4000-8000-00000000000${n}`,
      email: INPUT.email,
      displayName: INPUT.displayName,
      roleId: null,
      status: 'pending',
      inviteUrl: `http://web/auth/invite?token=secret-token-${n}`,
      expiresAt: `2027-01-0${n}T00:00:00.000Z`,
      emailSent,
      createdAt: `2026-12-2${n}T00:00:00.000Z`,
    },
  };
}

function routeTo(invite: unknown) {
  gatewayFetch.mockImplementation(async (path: string) => {
    if (path === '/tenant/users') return { ok: true, status: 201, data: DIRECTORY_ROW };
    if (path === '/tenant/users/invite') return invite;
    throw new Error(`unexpected path ${path}`);
  });
}

const invitePosts = () => gatewayFetch.mock.calls.filter(([p]) => p === '/tenant/users/invite');

beforeEach(() => {
  gatewayFetch.mockReset();
});

describe('inviteUserAction sends the invite email (E4R3-N1)', () => {
  it('adds the directory row, then posts the invitee to the emailing invite route', async () => {
    routeTo(inviteAnswer(1));
    await expect(inviteUserAction(INPUT)).resolves.toEqual({
      status: 'success',
      message: `Invited ${INPUT.email}`,
    });
    expect(gatewayFetch.mock.calls.map(([p]) => p)).toEqual([
      '/tenant/users',
      '/tenant/users/invite',
    ]);
    expect(gatewayFetch.mock.calls[0]![1]).toEqual({ method: 'POST', json: INPUT });
    // Roles stay on the directory row; the invite route gets the address and name only.
    expect(invitePosts()[0]![1]).toEqual({
      method: 'POST',
      json: { email: INPUT.email, displayName: INPUT.displayName },
      throwOnError: false,
    });
  });

  it('B2: two invite answers that differ only in per-invite fields give the same result, without the link', async () => {
    routeTo(inviteAnswer(1));
    const first = await inviteUserAction(INPUT);
    routeTo(inviteAnswer(2));
    const second = await inviteUserAction(INPUT);
    expect(invitePosts()).toHaveLength(2);
    expect(second).toEqual(first);
    expect(JSON.stringify([first, second])).not.toMatch(/token|auth\/invite|0000-4000/);
  });

  it.each([
    ['emailSent false (no sender configured)', inviteAnswer(1, false)],
    [
      'an invite-route error',
      {
        ok: false,
        status: 409,
        data: null,
        error: { code: 'CONFLICT', message: 'A pending invite already exists for x' },
      },
    ],
  ])(
    '%s: warns that the user was added but no email was sent, with fixed text',
    async (_name, answer) => {
      routeTo(answer);
      const result = await inviteUserAction(INPUT);
      // D-ULG-01: the row exists, so this is a warning (dialog closes), not an error.
      expect(result).toEqual({
        status: 'warning',
        message: `Added ${INPUT.email} to the users list, but the invite email could not be sent.`,
      });
      expect(JSON.stringify(result)).not.toContain('pending invite');
    },
  );

  it('an invite route that throws is reported the same way', async () => {
    gatewayFetch.mockImplementation(async (path: string) => {
      if (path === '/tenant/users') return { ok: true, status: 201, data: DIRECTORY_ROW };
      throw new Error('network down');
    });
    await expect(inviteUserAction(INPUT)).resolves.toMatchObject({ status: 'warning' });
    expect(invitePosts()).toHaveLength(1);
  });

  it('a refused directory add sends no invite email', async () => {
    gatewayFetch.mockImplementation(async (path: string) => {
      if (path === '/tenant/users') {
        throw new GatewayError({ status: 409, code: 'CONFLICT', message: 'exists' });
      }
      return inviteAnswer(1);
    });
    await expect(inviteUserAction(INPUT)).resolves.toMatchObject({ status: 'error' });
    expect(invitePosts()).toHaveLength(0);
  });
});
