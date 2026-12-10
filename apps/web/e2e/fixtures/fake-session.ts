import { createHmac } from 'node:crypto';

import type { Page } from '@playwright/test';
import { waitForStreamedContentOnNavigation } from '../helpers/streamed-content';
import {
  isKeycloakSessionMode,
  keycloakActorSub,
  keycloakSessionFor,
  type HarnessRole,
} from './keycloak-session';

/**
 * Mint an unsigned JWT the App Router middleware accepts (exp/tenant only).
 * Cookie `url` must match PLAYWRIGHT_BASE_URL host (localhost ≠ 127.0.0.1).
 * Does **not** satisfy gateway `jwtVerify` — use `createSignedJwt` for live writes.
 */
export function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

/**
 * HS256 JWT accepted by api-gateway `@fastify/jwt` when `JWT_SECRET` / issuer / audience match.
 * E2E-only helper — does not change production verification.
 *
 * UATENV-D28: with `E2E_SESSION_MODE=keycloak` (and no explicit signing options) this returns a
 * real Keycloak access token for the users-file account matching `payload.tenantId` and
 * `payload.roles` instead (see `keycloak-session.ts`). Other payload claims are not applied.
 */
export function createSignedJwt(
  payload: Record<string, unknown>,
  options: {
    secret?: string;
    issuer?: string;
    audience?: string;
  } = {},
): string {
  if (isKeycloakSessionMode() && Object.keys(options).length === 0) {
    return keycloakSessionFor(harnessSessionRequest(payload)).accessToken;
  }
  const secret =
    options.secret ?? process.env.JWT_SECRET?.trim() ?? 'dev-secret-change-in-production';
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: options.issuer ?? process.env.JWT_ISSUER ?? 'proctira-platform',
    aud: options.audience ?? process.env.JWT_AUDIENCE ?? 'proctira-api',
    iat: now,
    exp: now + 60 * 60 * 8,
    ...payload,
  };
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const encodedBody = Buffer.from(JSON.stringify(body)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(`${header}.${encodedBody}`)
    .digest('base64url');
  return `${header}.${encodedBody}.${signature}`;
}

/**
 * The id the gateway records as the actor (`recordedBy`, `decidedBy`, ...) for a session built
 * from `payload` by `createSignedJwt` or `setupGatewayTenantSession`.
 *
 * E3R2-N2: in Keycloak session mode the session belongs to the realm user picked by tenant and
 * role, and the gateway records that user's local identity (read from `GET /auth/me`), not the
 * persona `sub` the spec chose. Outside that mode it is `payload.sub`.
 */
export async function sessionActorSub(payload: {
  sub?: string;
  tenantId?: string;
  roles?: ReadonlyArray<{ roleId?: string; roleName?: string }>;
}): Promise<string> {
  if (!isKeycloakSessionMode()) return payload.sub ?? 'e2e-user';
  return keycloakActorSub(harnessSessionRequest(payload));
}

function harnessSessionRequest(payload: Record<string, unknown>): {
  tenantId?: string;
  roles?: HarnessRole[];
} {
  return {
    tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : undefined,
    roles: Array.isArray(payload.roles) ? (payload.roles as HarnessRole[]) : undefined,
  };
}

export async function setupFakeTenantSession(
  page: Page,
  overrides: Partial<{
    sub: string;
    email: string;
    displayName: string;
    tenantId: string;
    roles: Array<{ roleId: string; roleName: string; areaId: string | null }>;
  }> = {},
): Promise<void> {
  waitForStreamedContentOnNavigation(page);
  const now = Math.floor(Date.now() / 1000);
  const token = createFakeJwt({
    sub: overrides.sub ?? 'e2e-user',
    email: overrides.email ?? 'admin@tenant-a.test',
    displayName: overrides.displayName ?? 'E2E Admin',
    tenantId: overrides.tenantId ?? '00000000-0000-4000-8000-0000000000aa',
    roles: overrides.roles ?? [{ roleId: 'admin', roleName: 'Administrator', areaId: null }],
    iat: now,
    exp: now + 60 * 60 * 8,
  });

  const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3001';

  await page.context().addCookies([
    { name: 'access_token', value: token, url: baseUrl },
    { name: 'refresh_token', value: token, url: baseUrl },
  ]);
}

/**
 * Session cookies signed for both Next middleware and api-gateway writes.
 * Requires `JWT_SECRET` aligned with the running gateway.
 *
 * UATENV-D28: with `E2E_SESSION_MODE=keycloak` the cookies hold a real Keycloak access and
 * refresh token for the matching users-file account, so the web app's own refresh path runs.
 */
export async function setupGatewayTenantSession(
  page: Page,
  overrides: Partial<{
    sub: string;
    email: string;
    /** PRC-M538: IdP-asserted verified email (guardian offer matching). */
    emailVerified: boolean;
    displayName: string;
    tenantId: string;
    roles: Array<{ roleId: string; roleName: string; areaId: string | null }>;
  }> = {},
): Promise<void> {
  // S3-1: every later page.goto/page.reload waits for React's streamed content.
  waitForStreamedContentOnNavigation(page);
  const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3001';
  if (isKeycloakSessionMode()) {
    const session = keycloakSessionFor({
      tenantId: overrides.tenantId ?? '00000000-0000-4000-8000-000000000001',
      roles: overrides.roles ?? [
        { roleId: 'admin', roleName: 'SUPER_ADMIN' },
        { roleId: 'health', roleName: 'HEALTH_OFFICER' },
      ],
    });
    await page
      .context()
      .addCookies([
        { name: 'access_token', value: session.accessToken, url: baseUrl },
        ...(session.refreshToken
          ? [{ name: 'refresh_token', value: session.refreshToken, url: baseUrl }]
          : []),
      ]);
    return;
  }
  const token = createSignedJwt({
    sub: overrides.sub ?? 'e2e-user',
    email: overrides.email ?? 'admin@tenant-a.test',
    ...(overrides.emailVerified !== undefined ? { emailVerified: overrides.emailVerified } : {}),
    displayName: overrides.displayName ?? 'E2E Admin',
    tenantId: overrides.tenantId ?? '00000000-0000-4000-8000-000000000001',
    roles: overrides.roles ?? [
      { roleId: 'admin', roleName: 'SUPER_ADMIN', areaId: null },
      { roleId: 'health', roleName: 'HEALTH_OFFICER', areaId: null },
    ],
  });

  await page.context().addCookies([
    { name: 'access_token', value: token, url: baseUrl },
    { name: 'refresh_token', value: token, url: baseUrl },
  ]);
}
