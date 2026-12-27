import { afterEach, describe, expect, it, vi } from 'vitest';

import { PORTAL_STUDENT_ID, releasePersonaBeds, type GatewaySession } from './setup.js';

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
});
