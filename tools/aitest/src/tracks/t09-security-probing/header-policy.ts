/**
 * Security-header and cookie policy checker for t09.
 *
 * Pure functions that, given a response's headers (and whether the stack runs
 * in production mode), return the policy violations. Expectations follow OWASP
 * ASVS L2, the repo's own web baseline (`apps/web/security-headers.mjs`,
 * `apps/admin-console/src/lib/security-headers.ts`) and SECURITY.md.
 */
export type Surface = 'gateway' | 'web';
export type HeaderSeverity = 'high' | 'medium' | 'low';

export interface HeaderViolation {
  header: string;
  severity: HeaderSeverity;
  detail: string;
}

/** Lower-cases header names so lookups are case-insensitive. */
export function normaliseHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

export interface HeaderPolicyOptions {
  surface: Surface;
  production: boolean;
  /** Whether the response is an HTML document (web): CSP/frame checks apply. */
  html?: boolean;
}

export function checkSecurityHeaders(
  rawHeaders: Record<string, string>,
  o: HeaderPolicyOptions,
): HeaderViolation[] {
  const h = normaliseHeaders(rawHeaders);
  const v: HeaderViolation[] = [];

  // X-Content-Type-Options: nosniff — expected on every response.
  if ((h['x-content-type-options'] ?? '').toLowerCase() !== 'nosniff') {
    v.push({
      header: 'X-Content-Type-Options',
      severity: 'medium',
      detail: 'missing or not "nosniff"',
    });
  }

  // X-Powered-By must not leak the stack.
  if (h['x-powered-by']) {
    v.push({
      header: 'X-Powered-By',
      severity: 'low',
      detail: `leaks implementation: ${h['x-powered-by']}`,
    });
  }

  // Clickjacking defence: frame-ancestors (CSP) or X-Frame-Options.
  const csp = h['content-security-policy'] ?? '';
  const hasFrameAncestors = /frame-ancestors\s+/i.test(csp);
  const xfo = (h['x-frame-options'] ?? '').toLowerCase();
  if (o.surface === 'web' && o.html) {
    if (!hasFrameAncestors && xfo !== 'deny' && xfo !== 'sameorigin') {
      v.push({
        header: 'X-Frame-Options/frame-ancestors',
        severity: 'high',
        detail: 'no clickjacking protection on an HTML document',
      });
    }
    if (!csp) {
      v.push({
        header: 'Content-Security-Policy',
        severity: 'high',
        detail: 'no CSP on an HTML document',
      });
    }
    if (!h['referrer-policy']) {
      v.push({ header: 'Referrer-Policy', severity: 'low', detail: 'missing' });
    }
  }

  // HSTS is only meaningful over HTTPS / in production.
  if (o.production && !h['strict-transport-security']) {
    v.push({
      header: 'Strict-Transport-Security',
      severity: 'medium',
      detail: 'missing in production',
    });
  }

  return v;
}

export interface CookieFlags {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
}

/** Parses one Set-Cookie header value into its security flags. */
export function parseSetCookie(value: string): CookieFlags {
  const [pair = '', ...attrs] = value.split(';').map((s) => s.trim());
  const name = pair.split('=')[0] ?? '';
  const lower = attrs.map((a) => a.toLowerCase());
  const sameSiteAttr = attrs.find((a) => a.toLowerCase().startsWith('samesite='));
  return {
    name,
    httpOnly: lower.includes('httponly'),
    secure: lower.includes('secure'),
    ...(sameSiteAttr ? { sameSite: sameSiteAttr.split('=')[1] } : {}),
  };
}

/** Session/auth cookies that must carry HttpOnly (and Secure in production). */
export const SESSION_COOKIE_NAMES = ['access_token', 'refresh_token', 'session', 'sid'];

export function checkCookieFlags(
  setCookies: string[],
  o: { production: boolean },
): HeaderViolation[] {
  const v: HeaderViolation[] = [];
  for (const raw of setCookies) {
    const c = parseSetCookie(raw);
    const isSession = SESSION_COOKIE_NAMES.some((n) => c.name.toLowerCase().includes(n));
    if (!isSession) continue;
    if (!c.httpOnly) {
      v.push({
        header: `Set-Cookie:${c.name}`,
        severity: 'high',
        detail: 'session cookie without HttpOnly',
      });
    }
    if (o.production && !c.secure) {
      v.push({
        header: `Set-Cookie:${c.name}`,
        severity: 'high',
        detail: 'session cookie without Secure in production',
      });
    }
    if (!c.sameSite) {
      v.push({
        header: `Set-Cookie:${c.name}`,
        severity: 'medium',
        detail: 'session cookie without SameSite',
      });
    }
  }
  return v;
}

/**
 * CORS reflection check: a credentialed response that reflects an arbitrary
 * origin (or uses `*` with credentials) is unsafe.
 */
export function checkCorsResponse(
  rawHeaders: Record<string, string>,
  requestOrigin: string,
): HeaderViolation[] {
  const h = normaliseHeaders(rawHeaders);
  const allowOrigin = h['access-control-allow-origin'];
  const allowCreds = (h['access-control-allow-credentials'] ?? '').toLowerCase() === 'true';
  const v: HeaderViolation[] = [];
  if (!allowOrigin) return v;
  if (allowOrigin === '*' && allowCreds) {
    v.push({
      header: 'Access-Control-Allow-Origin',
      severity: 'high',
      detail: 'wildcard with credentials',
    });
  }
  if (allowOrigin === requestOrigin && allowCreds) {
    v.push({
      header: 'Access-Control-Allow-Origin',
      severity: 'high',
      detail: `reflects arbitrary origin ${requestOrigin} with credentials`,
    });
  }
  return v;
}
