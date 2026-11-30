// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/** PRC-L335: readiness reports missing runtime setting names, never values. */
describe('GET /api/ready (developer-portal)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is ready in production with no runtime settings', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'developer-portal' });
  });
});
