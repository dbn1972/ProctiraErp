/**
 * @vitest-environment node
 *
 * AIT-T09-002 (PR A T2.2): apps/web must not advertise its stack. Next.js sends
 * `X-Powered-By: Next.js` unless `poweredByHeader` is false; the other Next
 * apps in the repo already turn it off (apps/admin-console/next.config.mjs).
 */
import { describe, expect, it } from 'vitest';
import { nextConfig } from '../../next.config.mjs';

describe('apps/web next.config', () => {
  it('disables the X-Powered-By header', () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it('keeps the strict security-header baseline on every route', async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const all = rules.find((r) => r.source === '/:path*');
    const keys = (all?.headers ?? []).map((h) => h.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'Content-Security-Policy',
        'X-Frame-Options',
        'X-Content-Type-Options',
        'Referrer-Policy',
      ]),
    );
  });
});
