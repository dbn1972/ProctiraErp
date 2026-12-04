/**
 * CORS, CSRF and security-header phase of the t09 live suite.
 *
 * Checks: security headers on the gateway and on a web HTML document; a CORS
 * preflight from a disallowed origin is not approved; a credentialed request
 * with a hostile Origin is not reflected with credentials; session cookies
 * carry HttpOnly/SameSite. Production-only expectations (HSTS, Secure cookie,
 * /docs hidden) are recorded as skipped with a reason when the stack runs in
 * development mode.
 *
 * Case id `sec:hdr:*`, `sec:cors:*`, `sec:csrf:*`.
 */
import { ApiClient, type FindingsWriter, type ResultsRecorder } from '../../foundation/index.js';

import { type SecurityHarness } from './harness.js';
import {
  checkCookieFlags,
  checkCorsResponse,
  checkSecurityHeaders,
  type HeaderViolation,
} from './header-policy.js';

const EVIL_ORIGIN = 'https://evil.test';

function setCookiesOf(headers: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'set-cookie') out.push(v);
  return out;
}

function recordViolations(
  recorder: ResultsRecorder,
  findings: FindingsWriter,
  caseId: string,
  module: string,
  title: string,
  expected: string,
  violations: HeaderViolation[],
): void {
  recorder.record(caseId, violations.length === 0, {
    detail: violations.length ? violations.map((v) => `${v.header}: ${v.detail}`).join('; ') : 'ok',
  });
  for (const v of violations) {
    findings.add({
      severity: v.severity === 'high' ? 'high' : v.severity === 'medium' ? 'medium' : 'low',
      category: 'security',
      module,
      title: `${title}: ${v.header}`,
      evidence: `${caseId} -> ${v.header}: ${v.detail}`,
      expected,
      actual: v.detail,
      patch: '',
      prc_match: '',
    });
  }
}

export async function runWebSecurity(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const production = h.ctx.state.options.nodeEnv === 'production';

  // 1. Security headers on a real authenticated gateway API response.
  // Judged on a 200 handler response only: an auth-layer error response would
  // not show the headers the gateway sends with real data.
  const g = await h.api.base.request('GET', '/api/v1/notifications/preferences', {
    headers: h.adminHeader,
  });
  if (g.status !== 200) {
    recorder.record('sec:hdr:gateway:/api/v1/notifications/preferences', 'skip', {
      reason: `expected a 200 data response to judge headers on, got HTTP ${g.status}`,
    });
  } else {
    recordViolations(
      recorder,
      findings,
      'sec:hdr:gateway:/api/v1/notifications/preferences',
      'gateway',
      'Gateway security header',
      'OWASP baseline response headers (nosniff, no X-Powered-By, HSTS in production)',
      checkSecurityHeaders(g.headers, { surface: 'gateway', production }),
    );
  }

  // 2. Security headers on a web HTML document.
  let webUrl: string | undefined;
  try {
    webUrl = h.ctx.webUrl('web');
  } catch {
    webUrl = undefined;
  }
  if (webUrl) {
    const webClient = new ApiClient(webUrl);
    const w = await webClient.request('GET', '/login', {});
    recordViolations(
      recorder,
      findings,
      'sec:hdr:web:/login',
      'web',
      'Web security header',
      'CSP with frame-ancestors, X-Frame-Options, nosniff, Referrer-Policy',
      checkSecurityHeaders(w.headers, { surface: 'web', production, html: true }),
    );
    const cookieViolations = checkCookieFlags(setCookiesOf(w.headers), { production });
    recorder.record('sec:csrf:web-cookie-flags', cookieViolations.length === 0, {
      detail: cookieViolations.length
        ? cookieViolations.map((v) => `${v.header}: ${v.detail}`).join('; ')
        : setCookiesOf(w.headers).length === 0
          ? 'no Set-Cookie on this response (login sets cookies post-auth)'
          : 'session cookies carry HttpOnly/SameSite',
    });
    for (const v of cookieViolations) {
      findings.add({
        severity: v.severity === 'high' ? 'high' : 'medium',
        category: 'security',
        module: 'web',
        title: `Session cookie flag: ${v.header}`,
        evidence: `sec:csrf:web-cookie-flags -> ${v.detail}`,
        expected: 'HttpOnly, SameSite, and Secure in production on session cookies',
        actual: v.detail,
        patch: '',
        prc_match: '',
      });
    }
  } else {
    recorder.record('sec:hdr:web:skipped', 'skip', { reason: 'web app not served in this stack' });
  }

  // 3. CORS preflight from a disallowed origin must not be approved.
  const preflight = await h.api.base.request('OPTIONS', '/api/v1/notifications/preferences', {
    headers: {
      origin: EVIL_ORIGIN,
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization',
    },
  });
  const acao = (preflight.headers['access-control-allow-origin'] ?? '').trim();
  const preflightOk = acao !== EVIL_ORIGIN && acao !== '*';
  recorder.record('sec:cors:preflight-disallowed-origin', preflightOk, {
    detail: `ACAO=${acao || '(none)'} status=${preflight.status}`,
  });
  if (!preflightOk) {
    findings.add({
      severity: 'high',
      category: 'security',
      module: 'gateway',
      title: 'CORS approves a disallowed origin',
      evidence: `sec:cors:preflight-disallowed-origin -> ACAO=${acao}`,
      expected: 'preflight from an unlisted origin is not approved',
      actual: `Access-Control-Allow-Origin=${acao}`,
      patch: '',
      prc_match: '',
    });
  }

  // 4. Credentialed request with a hostile Origin must not reflect it + creds.
  const credResp = await h.api.base.request('GET', '/api/v1/notifications/preferences', {
    headers: { ...h.adminHeader, origin: EVIL_ORIGIN },
  });
  recordViolations(
    recorder,
    findings,
    'sec:cors:credentialed-reflection',
    'gateway',
    'CORS credentialed reflection',
    'no wildcard-with-credentials and no reflection of an arbitrary origin',
    checkCorsResponse(credResp.headers, EVIL_ORIGIN),
  );

  // 5. Production-only expectations.
  if (!production) {
    recorder.record('sec:hdr:production-only', 'skip', {
      reason:
        'HSTS / Secure cookie / /docs-hidden need a stack started with nodeEnv=production; no production-mode t09 suite is configured yet',
    });
  } else {
    const docs = await h.api.base.request('GET', '/docs/json', {});
    const docsHidden = docs.status === 404 || docs.status === 403;
    recorder.record('sec:hdr:docs-hidden-in-production', docsHidden, {
      detail: `GET /docs/json -> HTTP ${docs.status}`,
    });
    if (!docsHidden) {
      findings.add({
        severity: 'medium',
        category: 'security',
        module: 'gateway',
        title: 'OpenAPI docs exposed in production',
        evidence: `sec:hdr:docs-hidden-in-production -> HTTP ${docs.status}`,
        expected: '/docs hidden in production unless DOCS_PUBLIC=1',
        actual: `reachable (HTTP ${docs.status})`,
        patch: '',
        prc_match: '',
      });
    }
  }
}
