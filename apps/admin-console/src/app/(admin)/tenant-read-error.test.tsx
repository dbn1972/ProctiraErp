import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// PRC-H005 / UATENV-D38: when the gateway refuses the tenant read, the console must
// show the error. It must never render a live-looking "0 tenants" or "Not found".

const gatewayFetch = vi.fn();
vi.mock('@/lib/api/gateway', () => ({
  gatewayFetch: (...args: unknown[]) => gatewayFetch(...args),
  GATEWAY_UNREACHABLE_WRITE_ERROR: 'Gateway unreachable (test)',
}));
vi.mock('@/lib/auth/server', () => ({
  requireRole: vi.fn(async () => ({ user: { id: 'op', roles: ['platform_admin'] } })),
}));
vi.mock('./tenants/tenants-filter', () => ({ TenantsFilter: () => null }));
vi.mock('./tenants/[id]/copy-tenant-id', () => ({ CopyTenantId: () => null }));
vi.mock('./tenants/[id]/lifecycle-actions', () => ({ TenantLifecycleActions: () => null }));

import DashboardPage from './page';
import TenantsPage from './tenants/page';
import TenantDetailPage from './tenants/[id]/page';

const refused = {
  status: 401,
  ok: false,
  data: null,
  error: {
    code: 'TENANT_RESOLUTION_FAILED',
    message: 'Tenant could not be resolved for this request.',
  },
};

function respondTenants(tenantsResponse: unknown) {
  gatewayFetch.mockImplementation(async (path: string) => {
    if (path.startsWith('/tenants')) return tenantsResponse;
    if (path === '/health/system') {
      return {
        status: 200,
        ok: true,
        data: { generatedAt: '2026-11-29T00:00:00Z', adapters: [], queues: [], errors: [] },
      };
    }
    return { status: 200, ok: true, data: { items: [] } };
  });
}

function text(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

describe('tenant read errors in the admin console (PRC-H005)', () => {
  beforeEach(() => {
    gatewayFetch.mockReset();
  });

  it('tenants list shows the gateway error and no fabricated counts', async () => {
    respondTenants(refused);
    const html = renderToStaticMarkup(await TenantsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('data-testid="gateway-read-error"');
    expect(html).toContain('TENANT_RESOLUTION_FAILED');
    expect(html).not.toContain('No tenants match the current filters.');
    expect(text(html)).not.toMatch(/Total tenants 0/);
    expect(text(html)).toMatch(/Total tenants —/);
  });

  it('tenants list still shows a real empty result without an error', async () => {
    respondTenants({ status: 200, ok: true, data: { items: [] } });
    const html = renderToStaticMarkup(await TenantsPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain('data-testid="gateway-read-error"');
    expect(html).toContain('No tenants match the current filters.');
    expect(text(html)).toMatch(/Total tenants 0/);
  });

  it('tenant detail shows the gateway error instead of "Not found"', async () => {
    respondTenants(refused);
    const html = renderToStaticMarkup(
      await TenantDetailPage({
        params: Promise.resolve({ id: 'tnt_001' }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(html).toContain('data-testid="gateway-read-error"');
    expect(html).toContain('TENANT_RESOLUTION_FAILED');
    expect(html).not.toContain('data-testid="missing-resource"');
  });

  it('tenant detail keeps "Not found" for a real 404', async () => {
    respondTenants({
      status: 404,
      ok: false,
      data: null,
      error: { code: 'NOT_FOUND', message: 'Tenant not found' },
    });
    const html = renderToStaticMarkup(
      await TenantDetailPage({
        params: Promise.resolve({ id: 'tnt_404' }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(html).toContain('data-testid="missing-resource"');
    expect(html).not.toContain('data-testid="gateway-read-error"');
  });

  it('platform overview does not show 0 active tenants when the read failed', async () => {
    respondTenants(refused);
    const html = renderToStaticMarkup(await DashboardPage());
    expect(html).toContain('data-testid="gateway-read-error"');
    expect(html).toContain('TENANT_RESOLUTION_FAILED');
    expect(text(html)).not.toMatch(/Active tenants 0/);
    expect(text(html)).toMatch(/Active tenants — Unavailable/);
  });
});
