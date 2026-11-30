/**
 * PRC-M146: a failed or denied PHI / fees read renders an error state, not an empty list.
 *
 * Mocks only the transport (`gatewayFetch`), so the same test runs against the screens
 * before and after the conversion to `fetchList`.
 */
import { render, screen } from '@testing-library/react';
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
vi.mock('@/lib/load-entity-labels', () => ({
  loadStudentOptions: vi.fn(async () => []),
}));
vi.mock('./fees/_components/reconciliation-workspace', () => ({
  ReconciliationWorkspace: ({ batches }: { batches: unknown[] }) => (
    <p>reconciliation workspace with {batches.length} batches</p>
  ),
}));
vi.mock('./fees/_components/dunning-console', () => ({
  DunningConsole: ({ overdue }: { overdue: unknown[] }) => (
    <p>dunning console with {overdue.length} overdue</p>
  ),
}));

import { StudentHealthTab } from './students/_components/student-360-live-panels';
import FeesReconciliationPage from './fees/reconciliation/page';
import FeesDunningPage from './fees/dunning/page';

const STUDENT = '0b6f1e9c-5a43-4c4e-9d0a-1f2e3d4c5b6a';

function fail(status: number) {
  return { ok: false, status, data: null, error: { code: 'X', message: 'x' } };
}

function respond(byPath: (path: string) => unknown) {
  gatewayFetch.mockImplementation(async (path: string) => byPath(path));
}

beforeEach(() => {
  gatewayFetch.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('student 360 health tab (PHI)', () => {
  it('shows the denial when allergies are refused, not "No records"', async () => {
    respond((path) =>
      path.startsWith('/health/allergies')
        ? fail(403)
        : path.startsWith('/health/records')
          ? fail(404)
          : { ok: true, status: 200, data: { data: [] } },
    );
    render((await StudentHealthTab({ studentId: STUDENT })) as ReactElement);
    expect(screen.getByTestId('list-load-failure')).toHaveAttribute('data-failure-kind', 'denied');
    expect(screen.queryByText(/No records for this student/i)).not.toBeInTheDocument();
  });

  it('shows an outage on the health record, not "No records"', async () => {
    respond((path) =>
      path.startsWith('/health/records')
        ? fail(503)
        : { ok: true, status: 200, data: { data: [] } },
    );
    render((await StudentHealthTab({ studentId: STUDENT })) as ReactElement);
    expect(screen.getByTestId('list-load-failure')).toHaveAttribute(
      'data-failure-kind',
      'unavailable',
    );
  });

  it('still says "No records" when every read succeeds empty', async () => {
    respond((path) =>
      path.startsWith('/health/records')
        ? fail(404)
        : { ok: true, status: 200, data: { data: [] } },
    );
    render((await StudentHealthTab({ studentId: STUDENT })) as ReactElement);
    expect(screen.getByText(/No records for this student/i)).toBeInTheDocument();
    expect(screen.queryByTestId('list-load-failure')).not.toBeInTheDocument();
  });
});

describe('fees reconciliation and dunning', () => {
  it('reconciliation shows the failure when batches cannot be read', async () => {
    respond(() => fail(503));
    render((await FeesReconciliationPage({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(screen.getByTestId('list-load-failure')).toHaveAttribute(
      'data-failure-kind',
      'unavailable',
    );
    expect(screen.queryByText(/reconciliation workspace/)).not.toBeInTheDocument();
  });

  it('dunning shows the denial when the overdue feed is refused', async () => {
    respond((path) =>
      path.startsWith('/fees/reminders/overdue')
        ? fail(403)
        : { ok: true, status: 200, data: { data: [] } },
    );
    render((await FeesDunningPage()) as ReactElement);
    expect(screen.getByTestId('list-load-failure')).toHaveAttribute('data-failure-kind', 'denied');
    expect(screen.queryByText(/dunning console/)).not.toBeInTheDocument();
  });

  it('dunning renders the console when every read succeeds', async () => {
    respond(() => ({ ok: true, status: 200, data: { data: [], asOf: '2026-11-01' } }));
    render((await FeesDunningPage()) as ReactElement);
    expect(screen.getByText(/dunning console with 0 overdue/)).toBeInTheDocument();
  });
});
