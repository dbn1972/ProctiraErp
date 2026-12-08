#!/usr/bin/env node
/**
 * PRC-M429 — session cookie for the CI Lighthouse gate's authenticated pass.
 *
 * Prints `LHCI_AUTH_COOKIE` JSON (`[{ "name": "access_token", "value": … }]`)
 * for apps/web/lighthouserc.cjs. The token carries the claims the web
 * middleware reads (sub, tenantId, roles, exp) and is HS256-signed with a
 * random key generated here and discarded, so no verifier anywhere accepts
 * it. The CI Lighthouse job runs `next start` with no JWKS configured and no
 * deployed stage, where the middleware decodes claims without verifying them
 * (apps/web/src/lib/auth/verified-token.ts). Staging and production verify
 * against the IdP JWKS and refuse this token (PRC-L254).
 *
 * Usage: node tools/scripts/lhci-session-cookie.mjs [--tenant=<uuid>] [--ttl-seconds=<n>]
 */
import { createHmac, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const DEFAULT_TENANT_ID = '00000000-0000-4000-8000-000000000001';

/** @param {{ tenantId?: string, ttlSeconds?: number, now?: number }} [opts] */
export function lhciSessionToken({
  tenantId = DEFAULT_TENANT_ID,
  ttlSeconds = 2 * 60 * 60,
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      sub: 'lhci-admin',
      email: 'lhci-admin@tenant.test',
      displayName: 'Lighthouse CI',
      tenantId,
      roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: null }],
      iat: now,
      exp: now + ttlSeconds,
    }),
  ).toString('base64url');
  const signature = createHmac('sha256', randomBytes(32))
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${signature}`;
}

/** LHCI_AUTH_COOKIE value: JSON array in the Puppeteer setCookie shape. */
export function lhciAuthCookie(opts) {
  return JSON.stringify([{ name: 'access_token', value: lhciSessionToken(opts) }]);
}

function parseArgs(argv) {
  const opts = {};
  for (const arg of argv) {
    if (arg.startsWith('--tenant=')) opts.tenantId = arg.slice('--tenant='.length);
    else if (arg.startsWith('--ttl-seconds=')) {
      opts.ttlSeconds = Number(arg.slice('--ttl-seconds='.length));
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (opts.tenantId !== undefined && !/^[0-9a-f-]{36}$/i.test(opts.tenantId)) {
    throw new Error('--tenant must be a UUID');
  }
  if (opts.ttlSeconds !== undefined && !(opts.ttlSeconds > 0)) {
    throw new Error('--ttl-seconds must be a positive number');
  }
  return opts;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.stdout.write(`${lhciAuthCookie(parseArgs(process.argv.slice(2)))}\n`);
  } catch (err) {
    console.error(`lhci-session-cookie: ${err.message}`);
    process.exit(2);
  }
}
