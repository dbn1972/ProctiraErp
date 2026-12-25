/**
 * @vitest-environment node
 *
 * PRC-M057: there is no self-service signup (owner decision 2026-11-21). Tenants are
 * provisioned by the platform admin and users arrive by invite or SCIM, so the web app
 * defines no `/signup` page and no BFF proxy for the external auth service's
 * `/auth/signup` or `/tenant/signup-roles` endpoints, and `/signup` is not public.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import * as authApi from '@/lib/api/auth';
import { middleware } from '@/middleware';

const APP_DIR = join(__dirname);

describe('PRC-M057 self-service signup is disabled', () => {
  it.each([
    '(auth)/signup/page.tsx',
    'api/auth/signup/route.ts',
    'api/tenant/signup-roles/route.ts',
  ])('defines no %s', (file) => {
    expect(existsSync(join(APP_DIR, file)), file).toBe(false);
  });

  it('exports no signup client calls', () => {
    expect(Object.keys(authApi)).not.toContain('signUp');
    expect(Object.keys(authApi)).not.toContain('fetchSignupRoles');
    expect(Object.keys(authApi.AUTH_API_ENDPOINTS)).not.toContain('SIGNUP');
    expect(Object.keys(authApi.AUTH_API_ENDPOINTS)).not.toContain('SIGNUP_ROLES');
  });

  it('does not treat /signup as a public path', async () => {
    const response = await middleware(new NextRequest('http://localhost:3001/signup'));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toContain('/login');
  });
});
