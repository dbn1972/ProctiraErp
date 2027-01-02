import type { Page } from '@playwright/test';

import { setupGatewayTenantSession } from './fake-session';
import { isKeycloakSessionMode } from './keycloak-session';

export interface LoginCredentials {
  /**
   * Tenant subdomain (e.g. `tenant-a`). Used to set the `X-Tenant` cookie or
   * navigate to a tenant-specific URL when the platform multi-tenants by host.
   */
  tenantSubdomain?: string;
  email: string;
  password: string;
}

/**
 * Default credentials for the seeded `tenant-a` admin user.
 * Override with environment variables when running against a real backend.
 */
export const TENANT_A_ADMIN: LoginCredentials = {
  tenantSubdomain: process.env.E2E_TENANT_A_SUBDOMAIN ?? 'tenant-a',
  email: process.env.E2E_TENANT_A_EMAIL ?? 'admin@tenant-a.test',
  password: process.env.E2E_TENANT_A_PASSWORD ?? 'Password123!',
};

export const TENANT_B_ADMIN: LoginCredentials = {
  tenantSubdomain: process.env.E2E_TENANT_B_SUBDOMAIN ?? 'tenant-b',
  email: process.env.E2E_TENANT_B_EMAIL ?? 'admin@tenant-b.test',
  password: process.env.E2E_TENANT_B_PASSWORD ?? 'Password123!',
};

/**
 * Logs into the ProctiraERP web app via the `/login` page and waits for the
 * dashboard route to load.
 */
export async function login(page: Page, credentials: LoginCredentials): Promise<void> {
  if (credentials.tenantSubdomain) {
    // Some deployments resolve tenant via subdomain, others via cookie. Set a
    // cookie so tests work against either model without code changes.
    const url = new URL(page.url() === 'about:blank' ? 'http://localhost' : page.url());
    await page.context().addCookies([
      {
        name: 'tenant',
        value: credentials.tenantSubdomain,
        domain: url.hostname,
        path: '/',
      },
    ]);
  }

  await page.goto('/login');
  await page.getByLabel(/email/i).fill(credentials.email);
  await page.getByRole('textbox', { name: /^password$/i }).fill(credentials.password);
  await page.getByRole('button', { name: /sign in|log in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 });
}

/** Tenant the HS256 / Keycloak gateway session signs in to (the E2E seed's Tenant A). */
export const E2E_TENANT_A_ID =
  process.env.E2E_TENANT_A_ID ?? '00000000-0000-4000-8000-000000000001';

/**
 * Signs in with the gateway session cookie (HS256, or Keycloak under
 * E2E_SESSION_MODE=keycloak) and opens the dashboard, so the page ends where
 * `login()` leaves it: signed in, on the app shell.
 *
 * PRT-T08-1: this path used to add the cookies only. The page stayed on
 * about:blank, so the journey specs' first axe checkpoint scanned an empty
 * document and the language switcher was never found.
 */
export async function signInWithGatewaySession(
  page: Page,
  session: NonNullable<Parameters<typeof setupGatewayTenantSession>[1]> = {},
): Promise<void> {
  await setupGatewayTenantSession(page, {
    ...session,
    email: session.email ?? TENANT_A_ADMIN.email,
    tenantId: session.tenantId ?? E2E_TENANT_A_ID,
  });
  await page.goto('/');
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 });
  await page.locator('[data-shell]').first().waitFor({ state: 'visible', timeout: 30_000 });
}

/**
 * Convenience wrapper that signs in as the seeded Tenant A admin user.
 */
export async function loginAsTenantAdmin(
  page: Page,
  overrides: Partial<LoginCredentials> = {},
): Promise<void> {
  // Hosts without seeded password users (the backend-ready harness, cloud
  // agents) can opt into the HS256 gateway cookie the axe matrix already uses.
  // Tenant A only: tenant-B / isolation specs keep the real login.
  // UATENV-D28: E2E_SESSION_MODE=keycloak takes the same path with a real Keycloak session.
  if (
    (process.env.E2E_HS256_SESSION === '1' || isKeycloakSessionMode()) &&
    !overrides.tenantSubdomain
  ) {
    await signInWithGatewaySession(page, { email: overrides.email });
    return;
  }
  await login(page, { ...TENANT_A_ADMIN, ...overrides });
}

/**
 * Convenience wrapper that signs in as the seeded Tenant B admin user, used
 * by the tenant-isolation spec to verify cross-tenant data is invisible.
 */
export async function loginAsTenantBUser(
  page: Page,
  overrides: Partial<LoginCredentials> = {},
): Promise<void> {
  await login(page, { ...TENANT_B_ADMIN, ...overrides });
}

/**
 * Signs the user out via the user menu. Falls back to clearing storage if the
 * signout button cannot be located (helpful for partial UI deploys).
 */
export async function logout(page: Page): Promise<void> {
  const userMenu = page.getByRole('button', { name: /account|profile|user menu/i }).first();
  if (await userMenu.isVisible().catch(() => false)) {
    await userMenu.click();
    const signOut = page.getByRole('menuitem', { name: /sign out|log out|logout/i });
    if (await signOut.isVisible().catch(() => false)) {
      await signOut.click();
      await page.waitForURL((url) => url.pathname.startsWith('/login'), { timeout: 10_000 });
      return;
    }
  }
  await page.context().clearCookies();
  await page.goto('/login');
}
