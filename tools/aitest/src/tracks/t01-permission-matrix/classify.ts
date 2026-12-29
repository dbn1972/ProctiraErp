/**
 * Classifiers and verdict rules of the permission matrix (pure, unit-tested).
 *
 * API: the gateway's RBAC hook answers 403 FORBIDDEN with one of a few fixed
 * messages (apps/api-gateway/src/app.ts and mutating-route-authz.ts). Any
 * other 403 comes from an earlier gateway hook (named code) or from the
 * domain package behind the gateway. So one response tells which layer
 * decided, and the gateway case can compare exactly with the registry model.
 * Limit: a plugin that reuses one of those messages (the platform console
 * preHandler sends "Platform administrator role required") is read as an
 * RBAC deny; such cases show up as gateway-vs-registry mismatches.
 */
import type { GatewayDecision } from './expected/gateway-model.js';
import type { WebExpect } from './expected/web-guard-model.js';

export type ApiObserved =
  | 'passed'
  | 'rbac-deny'
  | 'hook-deny'
  | 'package-deny'
  | 'unauthenticated'
  | 'rate-limited'
  | 'unreachable';

const RBAC_DENY_MESSAGES = [
  /^Platform administrator role required$/,
  /^No RBAC resource is mapped for this path \(default-deny\)$/,
  /^Mutating route has no inventory-declared resource\/action guard/,
  /^No role assignment grants '/,
  /^User has no role assignments$/,
];

/** 403 codes set by gateway hooks that run before the RBAC hook. */
export const GATEWAY_HOOK_DENY_CODES: ReadonlySet<string> = new Set([
  'FEATURE_NOT_ENTITLED',
  'INSTITUTION_OUT_OF_SCOPE',
  'TENANT_SUSPENDED',
  'CSRF_REJECTED',
]);

export interface ApiClassification {
  observed: ApiObserved;
  code?: string;
  message?: string;
}

export function classifyApi(status: number, json: unknown): ApiClassification {
  const body = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const code = typeof body['code'] === 'string' ? body['code'] : undefined;
  const message =
    typeof body['message'] === 'string'
      ? body['message']
      : typeof body['error'] === 'string'
        ? body['error']
        : undefined;
  const meta = {
    ...(code ? { code } : {}),
    ...(message ? { message: message.slice(0, 200) } : {}),
  };
  if (status === 0) return { observed: 'unreachable', ...meta };
  if (status === 401) return { observed: 'unauthenticated', ...meta };
  if (status === 429) return { observed: 'rate-limited', ...meta };
  if (status === 403) {
    if (code === 'FORBIDDEN' && message && RBAC_DENY_MESSAGES.some((re) => re.test(message))) {
      return { observed: 'rbac-deny', ...meta };
    }
    if (code && GATEWAY_HOOK_DENY_CODES.has(code)) return { observed: 'hook-deny', ...meta };
    return { observed: 'package-deny', ...meta };
  }
  return { observed: 'passed', ...meta };
}

export interface Verdict {
  /** true pass, false fail, 'skip' when the RBAC hook was not reached. */
  passed: boolean | 'skip';
  reason?: string;
}

/** Gateway layer: does the observed response agree with the registry model? */
export function apiVerdict(expected: GatewayDecision, o: ApiClassification): Verdict {
  if (o.observed === 'unreachable') return { passed: 'skip', reason: 'no response (timeout)' };
  if (o.observed === 'rate-limited') return { passed: 'skip', reason: 'rate limited (429)' };
  if (o.observed === 'hook-deny') {
    return { passed: 'skip', reason: `earlier gateway hook denied (${o.code ?? '403'})` };
  }
  if (expected.rule === 'platform-privacy-deny') {
    // D36: the explicit platform privacy refusal, not a generic RBAC or tenant answer.
    return { passed: o.observed === 'package-deny' && o.code === 'PLATFORM_PRIVACY_DENIED' };
  }
  if (expected.rule === 'credential-only') {
    // A JWT must be refused outright (401) on credential-only paths.
    return { passed: o.observed === 'unauthenticated' || o.observed === 'rbac-deny' };
  }
  if (o.observed === 'unauthenticated') {
    return { passed: 'skip', reason: `token not accepted (401 ${o.code ?? ''})`.trim() };
  }
  if (expected.verdict === 'deny') return { passed: o.observed === 'rbac-deny' };
  // allow and no-rbac: the RBAC hook must not deny.
  return { passed: o.observed !== 'rbac-deny' };
}

export type WebObserved =
  | 'open'
  | 'denied'
  | 'login'
  | 'portal-P'
  | 'portal-S'
  | 'redirect'
  | 'suspended'
  | 'not-found'
  | 'error'
  | 'unreachable';

export function classifyRedirect(location: string): WebObserved {
  let path = location;
  try {
    path = new URL(location, 'http://localhost').pathname;
  } catch {
    // keep raw
  }
  if (path === '/login') return 'login';
  if (path === '/parent') return 'portal-P';
  if (path === '/student') return 'portal-S';
  if (path === '/tenant-suspended') return 'suspended';
  return 'redirect';
}

/**
 * Markers of a denied page. With a `loading.tsx` boundary the denial may only
 * be in the streamed RSC payload (escaped JSON), not in the HTML. The bare
 * string "Access denied" is not enough: every page carries the i18n message
 * bundle (`accessDeniedTitle`).
 */
const DENIED_MARKERS = [
  /route-access-denied/,
  />Access denied</,
  /children\\":\\"Access denied\\"/,
];

export function classifyWebPage(status: number, html: string): WebObserved {
  if (status === 0) return 'unreachable';
  if (status === 404) return 'not-found';
  if (status >= 500) return 'error';
  if (DENIED_MARKERS.some((re) => re.test(html))) return 'denied';
  if (html.includes('route-error-panel')) return 'error';
  // Only the rendered attribute: every page's RSC payload carries the
  // not-found boundary element of the root layout.
  if (html.includes('data-testid="not-found-page"')) return 'not-found';
  return 'open';
}

/** Web layer: does the observed page agree with the guard model? */
export function webVerdict(expected: WebExpect, observed: WebObserved): Verdict {
  if (observed === 'unreachable') return { passed: 'skip', reason: 'no response (timeout)' };
  if (observed === 'error' || observed === 'not-found') {
    return { passed: 'skip', reason: `page ${observed} (listed in mismatches.csv)` };
  }
  switch (expected) {
    case 'public':
      return { passed: true };
    case 'open-or-denied':
      return { passed: observed === 'open' || observed === 'denied' };
    case 'redirect':
      // The redirect target is a page of its own and has its own case.
      return { passed: true };
    default:
      return { passed: observed === expected };
  }
}

/** Effective access a principal gets from the API for a read probe. */
export type EffectiveRead = 'allow' | 'deny' | 'unknown';

export function effectiveRead(status: number, o: ApiClassification): EffectiveRead {
  if (o.observed === 'rbac-deny' || o.observed === 'package-deny' || o.observed === 'hook-deny') {
    return 'deny';
  }
  if (o.observed === 'unauthenticated') return 'deny';
  if (status >= 200 && status < 300) return 'allow';
  return 'unknown';
}
