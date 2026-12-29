import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  gatewaySession,
  PORTAL_STUDENT_ID,
  releasePersonaBeds,
  type GatewaySession,
} from './setup.js';

const session: GatewaySession = { gateway: 'http://gw.test', tenantId: 't-s', token: 'tok' };
const OTHER_STUDENT = '00000000-0000-4000-8000-0000000000ff';

interface Assignment {
  id: string;
  studentId: string;
  bedId: string;
  isActive: boolean;
}

/** Fake gateway: beds, two pages of assignments, and the vacate route. */
function fakeGateway(assignments: Assignment[][]) {
  const vacated: string[] = [];
  const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
    const u = new URL(String(url));
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    if (u.pathname === '/api/v1/hostel/beds')
      return json({
        data: [
          { id: 'bed-run1', bedLabel: 'Bed b173d6' },
          { id: 'bed-run2', bedLabel: 'Bed 0a1b2c' },
          { id: 'bed-real', bedLabel: 'Bed 12' },
        ],
      });
    if (u.pathname === '/api/v1/hostel/assignments') {
      const page = Number(u.searchParams.get('page'));
      return json({ data: assignments[page - 1] ?? [], meta: { totalPages: assignments.length } });
    }
    const m = /^\/api\/v1\/hostel\/assignments\/([^/]+)\/vacate$/.exec(u.pathname);
    if (m && init?.method === 'POST') {
      vacated.push(m[1]!);
      return json({ id: m[1], isActive: false });
    }
    return json({ message: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { vacated };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('releasePersonaBeds (E4R3-N2)', () => {
  it('vacates the active persona-bed assignment an earlier run left, on any page', async () => {
    const gw = fakeGateway([
      [
        { id: 'a-other', studentId: OTHER_STUDENT, bedId: 'bed-run2', isActive: true },
        { id: 'a-ended', studentId: PORTAL_STUDENT_ID, bedId: 'bed-run2', isActive: false },
      ],
      [{ id: 'a-left', studentId: PORTAL_STUDENT_ID, bedId: 'bed-run1', isActive: true }],
    ]);
    await expect(releasePersonaBeds(session)).resolves.toEqual(['a-left']);
    expect(gw.vacated).toEqual(['a-left']);
  });

  it('leaves an assignment on a bed no persona run created', async () => {
    const gw = fakeGateway([
      [{ id: 'a-real', studentId: PORTAL_STUDENT_ID, bedId: 'bed-real', isActive: true }],
    ]);
    await expect(releasePersonaBeds(session)).resolves.toEqual([]);
    expect(gw.vacated).toEqual([]);
  });

  it('does nothing on a fresh stack', async () => {
    const gw = fakeGateway([[]]);
    await expect(releasePersonaBeds(session)).resolves.toEqual([]);
    expect(gw.vacated).toEqual([]);
  });

  it('reads one page when the list has no meta', async () => {
    const pages: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/hostel/assignments') pages.push(u.searchParams.get('page')!);
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }),
    );
    await expect(releasePersonaBeds(session)).resolves.toEqual([]);
    expect(pages).toEqual(['1']);
  });

  it('rejects on a non-2xx vacate with method, path and status only', async () => {
    const leftover = { id: 'a-left', studentId: PORTAL_STUDENT_ID, bedId: 'bed-run1' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/hostel/beds')
          return new Response(
            JSON.stringify({ data: [{ id: 'bed-run1', bedLabel: 'Bed b173d6' }] }),
          );
        if (u.pathname === '/api/v1/hostel/assignments')
          return new Response(
            JSON.stringify({ data: [{ ...leftover, isActive: true }], meta: { totalPages: 1 } }),
          );
        return new Response(JSON.stringify({ message: 'end date before start date' }), {
          status: 422,
        });
      }),
    );
    const err = await releasePersonaBeds(session).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('POST /hostel/assignments/a-left/vacate HTTP 422');
    expect((err as Error).message).not.toContain('tok');
  });
});

describe('gatewaySession (E4R3-N2 warden sign-in)', () => {
  function fakeSignIn(status: number, body: unknown) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL | string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify(body), { status });
      }),
    );
    return calls;
  }

  it('returns the bearer token from a 200 sign-in, sent with the tenant header', async () => {
    const calls = fakeSignIn(200, { accessToken: 'warden-token' });
    await expect(gatewaySession('http://gw.test', 't-s', 'uat-warden', 'pw-1')).resolves.toEqual({
      gateway: 'http://gw.test',
      tenantId: 't-s',
      token: 'warden-token',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://gw.test/api/v1/auth/password');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(new Headers(calls[0]!.init?.headers).get('x-tenant-id')).toBe('t-s');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      username: 'uat-warden',
      password: 'pw-1',
    });
  });

  it('rejects a 401 without echoing the password', async () => {
    fakeSignIn(401, { message: 'invalid credentials' });
    const err = await gatewaySession('http://gw.test', 't-s', 'uat-warden', 'pw-1').catch(
      (e: unknown) => e as Error,
    );
    expect((err as Error).message).toBe('gateway password sign-in HTTP 401');
    expect((err as Error).message).not.toContain('pw-1');
  });

  it('rejects an MFA challenge, which carries no access token', async () => {
    fakeSignIn(401, { status: 'mfa_required', mfaToken: 'mfa-secret', method: 'totp' });
    const err = await gatewaySession('http://gw.test', 't-s', 'uat-warden', 'pw-1').catch(
      (e: unknown) => e as Error,
    );
    expect((err as Error).message).toBe('gateway password sign-in HTTP 401');
    expect((err as Error).message).not.toContain('mfa-secret');
  });

  it('rejects a 200 whose body has no access token', async () => {
    fakeSignIn(200, { provider: 'keycloak' });
    await expect(gatewaySession('http://gw.test', 't-s', 'uat-warden', 'pw-1')).rejects.toThrow(
      'gateway password sign-in HTTP 200',
    );
  });
});
