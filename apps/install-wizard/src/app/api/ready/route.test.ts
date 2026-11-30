// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/** PRC-L335: readiness reports missing runtime setting names, never values. */
describe('GET /api/ready (install-wizard)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is ready in development without INSTALL_LOCK_FILE', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('INSTALL_LOCK_FILE', '');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'install-wizard' });
  });
  it('is not ready in production without INSTALL_LOCK_FILE', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('INSTALL_LOCK_FILE', '');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'install-wizard',
      missing: ['INSTALL_LOCK_FILE'],
    });
  });
  it('is ready in production with INSTALL_LOCK_FILE', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('INSTALL_LOCK_FILE', '/var/lib/proctira/install.lock');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'install-wizard' });
  });
});
