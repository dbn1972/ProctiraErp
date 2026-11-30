/**
 * PRC-M129: Student Records names every row and pages transcripts and jobs.
 *
 *   • a transcript for a student outside the first 100 directory rows shows that
 *     student's name, never the generic "Student";
 *   • transcripts and report-card jobs are read one server-side page at a time;
 *   • the transcript picker searches the whole directory, not just the first page.
 *
 * Only the transport (`gatewayFetch`) is mocked, so the test runs unchanged against the
 * page before and after the fix.
 */
import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayFetch = vi.fn();
vi.mock('@/lib/api/gateway', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/gateway')>('@/lib/api/gateway');
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetch(...args) };
});
vi.mock('@/lib/auth/domain-route-access', () => ({
  hasDashboardDomainRouteAccess: vi.fn(async () => true),
}));
vi.mock('@/app/(dashboard)/gradebook-actions', () => ({ issueTranscriptAction: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import StudentRecordsPage from './page';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

const FIRST_PAGE = Array.from({ length: 100 }, (_, i) => ({
  id: uuid(i + 1),
  firstName: `First${i + 1}`,
  lastName: `Last${i + 1}`,
  customData: {},
}));
const LATE_STUDENT = { id: uuid(150), firstName: 'Zara', lastName: 'Khan', customData: {} };

function ok(data: unknown) {
  return { ok: true, status: 200, data };
}

beforeEach(() => {
  gatewayFetch.mockReset();
  gatewayFetch.mockImplementation(async (path: string) => {
    if (path.startsWith('/students?')) {
      return ok({
        data: FIRST_PAGE,
        meta: { page: 1, pageSize: 100, totalItems: 150, totalPages: 2 },
      });
    }
    if (path === `/students/${LATE_STUDENT.id}`) return ok(LATE_STUDENT);
    if (path.startsWith('/students/')) return { ok: false, status: 404, data: null };
    if (path.startsWith('/gradebook/transcripts')) {
      return ok({
        data: [
          {
            id: 't-1',
            studentId: LATE_STUDENT.id,
            version: 1,
            status: 'ISSUED',
            issuedAt: '2026-11-01T00:00:00.000Z',
            checksumSha256: 'a'.repeat(64),
          },
        ],
        meta: { page: 1, pageSize: 25, totalItems: 40, totalPages: 2 },
      });
    }
    if (path.startsWith('/gradebook/report-cards')) {
      return ok({ data: [], meta: { page: 1, pageSize: 10, totalItems: 0, totalPages: 0 } });
    }
    return ok({ data: [] });
  });
});

describe('Student Records (PRC-M129)', () => {
  it('names a student outside the first directory page instead of "Student"', async () => {
    render((await StudentRecordsPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    const table = screen.getByRole('table');
    const cells = within(table)
      .getAllByRole('cell')
      .map((cell) => cell.textContent ?? '');
    expect(cells).toContain('Zara Khan');
    expect(cells).not.toContain('Student');
  });

  it('reads transcripts and jobs one page at a time and shows the totals', async () => {
    render(
      (await StudentRecordsPage({ searchParams: Promise.resolve({ page: '1' }) })) as ReactElement,
    );
    const paths = gatewayFetch.mock.calls.map(([path]) => String(path));
    expect(paths.find((p) => p.startsWith('/gradebook/transcripts'))).toMatch(
      /[?&]page=1&pageSize=25\b/,
    );
    expect(paths.find((p) => p.startsWith('/gradebook/report-cards'))).toMatch(
      /[?&]page=1&pageSize=10\b/,
    );
    expect(screen.getByText(/of 40 transcripts/)).toBeInTheDocument();
  });

  it('offers a directory-wide search in the transcript picker', async () => {
    render((await StudentRecordsPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(screen.getByRole('combobox', { name: /Student/ })).toBeInTheDocument();
    // The first page is 100 of 150 students: the picker says so and searches everyone.
    expect(screen.getByText(/Showing 100 of 150/)).toBeInTheDocument();
  });
});
