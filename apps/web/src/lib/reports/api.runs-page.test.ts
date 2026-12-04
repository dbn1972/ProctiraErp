/**
 * PRC-L143: the run history reads one server-side page and keeps the gateway totals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayFetch = vi.fn();
vi.mock('@/lib/api/gateway', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/gateway')>('@/lib/api/gateway');
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetch(...args) };
});

import { listReportRunsPage } from './api';

beforeEach(() => {
  gatewayFetch.mockReset();
});

describe('listReportRunsPage (PRC-L143)', () => {
  it('requests the page and returns the gateway meta', async () => {
    const meta = { page: 2, pageSize: 25, totalItems: 30, totalPages: 2 };
    gatewayFetch.mockResolvedValue({ ok: true, status: 200, data: { data: [], meta } });
    const result = await listReportRunsPage({ page: 2 });
    expect(gatewayFetch.mock.calls[0]![0]).toBe('/reports/runs?page=2&pageSize=25');
    expect(result).toMatchObject({ runs: [], meta, source: 'gateway' });
  });

  it('caps pageSize at the gateway maximum', async () => {
    gatewayFetch.mockResolvedValue({ ok: true, status: 200, data: { data: [] } });
    await listReportRunsPage({ page: 1, pageSize: 500 });
    expect(gatewayFetch.mock.calls[0]![0]).toBe('/reports/runs?page=1&pageSize=100');
  });

  it('reports a failed read as scaffold with no rows', async () => {
    gatewayFetch.mockResolvedValue({ ok: false, status: 503, data: null });
    const result = await listReportRunsPage({ page: 1 });
    expect(result.source).toBe('scaffold');
    expect(result.runs).toEqual([]);
  });
});
