// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/** PRC-L335: readiness reports missing runtime setting names, never values. */
describe('GET /api/ready (public-website)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('is ready outside production without a contact sink', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CONTACT_WEBHOOK_URL', '');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'public-website' });
  });
  it('is not ready in production without CONTACT_WEBHOOK_URL (PRC-L223)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CONTACT_WEBHOOK_URL', '');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'public-website',
      missing: ['CONTACT_WEBHOOK_URL'],
    });
  });
  it('is not ready in production with a non-https sink, without echoing it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CONTACT_WEBHOOK_URL', 'http://crm.internal/hook-s3cr3t');
    const res = GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body).toEqual({
      status: 'not_ready',
      service: 'public-website',
      missing: ['CONTACT_WEBHOOK_URL'],
    });
    expect(JSON.stringify(body)).not.toContain('s3cr3t');
  });
  it('is ready in production with an https sink', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CONTACT_WEBHOOK_URL', 'https://crm.example/hook');
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ready', service: 'public-website' });
  });
});
