// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/** PRC-L335: readiness reports missing runtime setting names, never values. */
describe('GET /api/ready (registration-portal)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is ready outside production without GATEWAY_URL', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('GATEWAY_URL', '');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'registration-portal' });
  });
  it('is not ready in production without GATEWAY_URL', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GATEWAY_URL', '');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'registration-portal',
      missing: ['GATEWAY_URL'],
    });
  });
  it('is not ready when GATEWAY_URL is not an absolute URL, without echoing it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GATEWAY_URL', 'not-a-url-s3cr3t');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'registration-portal',
      missing: ['GATEWAY_URL'],
    });
    expect(JSON.stringify(body)).not.toContain('s3cr3t');
  });
  it('is ready in production with GATEWAY_URL', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GATEWAY_URL', 'http://proctira-api-gateway');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'registration-portal' });
  });
});
