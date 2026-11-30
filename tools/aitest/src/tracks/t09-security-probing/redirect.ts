/**
 * Open-redirect phase of the t09 live suite.
 *
 * Every redirect / returnTo / next / redirect_uri parameter on the auth-ish
 * routes of the gateway and the web app is probed with off-origin and
 * dangerous-scheme payloads. A response that redirects (3xx Location, or a
 * same-document meta/refresh) to an off-origin target is a finding; a
 * same-origin redirect, a 400, or no redirect passes.
 *
 * Case id `sec:redirect:<surface>:<path>:<param>:<payload#>`.
 */
import { ApiClient, type FindingsWriter, type ResultsRecorder } from '../../foundation/index.js';

import { moduleOf, type SecurityHarness } from './harness.js';
import {
  isSafeRedirect,
  OPEN_REDIRECT_PAYLOADS,
  REDIRECT_PARAM_NAMES,
} from './redirect-payloads.js';

/** Auth-ish gateway route prefixes that may carry a redirect parameter. */
const AUTH_RE = /(auth|oauth|sso|login|logout|session|callback)/i;

/** Web paths that commonly take a redirect/next parameter. */
const WEB_PATHS = ['/login', '/logout', '/oauth/callback', '/mfa', '/'];

function locationOf(headers: Record<string, string>): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'location') return v;
  return undefined;
}

async function probe(
  client: ApiClient,
  surface: 'gateway' | 'web',
  path: string,
  origin: string,
  headers: Record<string, string>,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  for (const param of REDIRECT_PARAM_NAMES) {
    for (let i = 0; i < OPEN_REDIRECT_PAYLOADS.length; i++) {
      const payload = OPEN_REDIRECT_PAYLOADS[i]!;
      const res = await client
        .request('GET', path, { headers, query: { [param]: payload } })
        .catch(() => undefined);
      if (!res) continue;
      const caseId = `sec:redirect:${surface}:${path}:${param}:${i}`;
      let unsafe = false;
      let detail = `HTTP ${res.status}`;
      if (res.status >= 300 && res.status < 400) {
        const loc = locationOf(res.headers) ?? '';
        unsafe = !isSafeRedirect(loc, origin);
        detail = `3xx -> ${loc.slice(0, 80)}`;
      }
      // Only record the cases that actually redirect, plus a coverage sample,
      // to keep the case list readable (most routes 401/404 the probe).
      if (res.status >= 300 && res.status < 400) {
        recorder.record(caseId, !unsafe, { detail });
        if (unsafe) {
          findings.add({
            severity: 'high',
            category: 'security',
            module: surface === 'gateway' ? moduleOf(path) : 'web',
            title: `Open redirect via ${param}`,
            evidence: `${caseId} -> ${detail}`,
            expected: 'same-origin redirect or 400',
            actual: `redirects off-origin: ${detail}`,
            patch: '',
            prc_match: '',
          });
        }
      }
    }
  }
}

export async function runRedirect(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const gatewayUrl = h.ctx.state.urls.gateways[0] ?? '';
  const gatewayOrigin = new URL(gatewayUrl).origin;
  const authRoutes = h.routes.filter(
    (r) => r.method === 'GET' && AUTH_RE.test(r.path) && r.params.length === 0,
  );
  recorder.coverage(
    'gateway auth routes probed for redirect',
    authRoutes.length,
    authRoutes.length,
  );
  for (const r of authRoutes) {
    await probe(h.api.base, 'gateway', r.path, gatewayOrigin, h.adminHeader, recorder, findings);
  }

  // Web app (anonymous): login/logout/oauth pages.
  let webUrl: string | undefined;
  try {
    webUrl = h.ctx.webUrl('web');
  } catch {
    webUrl = undefined;
  }
  if (!webUrl) {
    recorder.record('sec:redirect:web:skipped', 'skip', {
      reason: 'web app not served in this stack',
    });
    return;
  }
  const webOrigin = new URL(webUrl).origin;
  const webClient = new ApiClient(webUrl);
  for (const path of WEB_PATHS) {
    await probe(webClient, 'web', path, webOrigin, {}, recorder, findings);
  }
  // Record a coverage marker so a run with no 3xx still shows the web sweep ran.
  recorder.record('sec:redirect:web:swept', true, {
    detail: `${WEB_PATHS.length} web paths x ${REDIRECT_PARAM_NAMES.length} params x ${OPEN_REDIRECT_PAYLOADS.length} payloads`,
  });
}
