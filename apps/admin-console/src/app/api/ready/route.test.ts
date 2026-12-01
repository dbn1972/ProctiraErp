// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/** PRC-L335: readiness reports missing runtime setting names, never values. */
describe('GET /api/ready (admin-console)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is ready outside production without upstream URLs', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('GATEWAY_URL', '');
    vi.stubEnv('NEXT_PUBLIC_GATEWAY_URL', '');
    vi.stubEnv('AUTH_SERVICE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_SERVICE_URL', '');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'admin-console' });
  });
  it('is not ready in production without gateway and auth URLs', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GATEWAY_URL', '');
    vi.stubEnv('NEXT_PUBLIC_GATEWAY_URL', '');
    vi.stubEnv('AUTH_SERVICE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_SERVICE_URL', '');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'admin-console',
      missing: ['GATEWAY_URL', 'AUTH_SERVICE_URL'],
    });
  });
  it('is ready in production with both URLs', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GATEWAY_URL', 'http://proctira-api-gateway');
    vi.stubEnv('NEXT_PUBLIC_GATEWAY_URL', '');
    vi.stubEnv('AUTH_SERVICE_URL', 'http://proctira-api-gateway');
    vi.stubEnv('NEXT_PUBLIC_AUTH_SERVICE_URL', '');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'admin-console' });
  });
});
