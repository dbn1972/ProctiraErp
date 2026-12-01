/**
 * Open-redirect phase of the t09 live suite.
 *
 * Every redirect / returnTo / next / redirect_uri parameter on the auth-ish
 * routes of the gateway and the web app is probed with off-origin and
 * dangerous-scheme payloads. A response that redirects (3xx Location) to an
 * off-origin target is a finding; a same-origin redirect, a 400, or no
 * redirect passes. A bounce to the configured Keycloak is the normal login or
 * logout flow: it passes while Keycloak's next hop is server-chosen, and when
 * the gateway forwards the probe as Keycloak's next hop, Keycloak itself is
 * asked whether it honours it.
 *
 * Session-ending routes (`/auth/logout`) are probed anonymously, so a probe
 * cannot revoke the admin token the other routes use. Only routes that gave
 * at least one non-auth answer (not 401/403/429, delivered) count as probed;
 * `sec:redirect-gateway:reached-handler` fails when too few probes did.
 *
 * Case id `sec:redirect:<surface>:<path>:<param>:<payload#>`.
 */
import {
  ApiClient,
  keycloakJwksUrl,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';

import {
  inconclusiveReason,
  isSessionEnding,
  moduleOf,
  paced,
  ReachTally,
  recordReach,
  type SecurityHarness,
} from './harness.js';
import {
  idpHonoursNextHop,
  judgeRedirect,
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

/** Asks the IdP whether it would send the browser to a forwarded next hop. */
async function askIdp(
  idpUrl: string,
  payload: string,
): Promise<{ honoured: boolean; note: string }> {
  try {
    const res = await fetch(idpUrl, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    const body = (await res.text()).slice(0, 4000);
    const loc = res.headers.get('location') ?? undefined;
    const honoured = idpHonoursNextHop(res.status, loc, body, payload);
    return {
      honoured,
      note: `IdP answered HTTP ${res.status}${loc ? ` -> ${loc.slice(0, 60)}` : ''}${honoured ? ' (forwarded target accepted)' : ' (forwarded target refused)'}`,
    };
  } catch (e) {
    return { honoured: false, note: `IdP not reachable: ${(e as Error).message}` };
  }
}

interface ProbeTarget {
  client: ApiClient;
  surface: 'gateway' | 'web';
  path: string;
  origin: string;
  headers: Record<string, string>;
  idpOrigins: readonly string[];
}

async function probe(
  t: ProbeTarget,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
  reach?: ReachTally,
): Promise<boolean> {
  let answered = false;
  for (const param of REDIRECT_PARAM_NAMES) {
    for (let i = 0; i < OPEN_REDIRECT_PAYLOADS.length; i++) {
      const payload = OPEN_REDIRECT_PAYLOADS[i]!;
      const res = await paced(() =>
        t.client.request('GET', t.path, { headers: t.headers, query: { [param]: payload } }),
      ).catch(() => undefined);
      reach?.add(res?.status ?? 0);
      if (!res) continue;
      if (inconclusiveReason(res.status) === undefined) answered = true;
      // Only redirects are recorded, to keep the case list readable.
      if (res.status < 300 || res.status >= 400) continue;
      const caseId = `sec:redirect:${t.surface}:${t.path}:${param}:${i}`;
      const loc = locationOf(res.headers) ?? '';
      const v = judgeRedirect(loc, t.origin, payload, t.idpOrigins);
      let unsafe = v.kind === 'unsafe';
      let detail = `3xx -> ${loc.slice(0, 80)}`;
      if (v.kind === 'safe') detail += ` (${v.why})`;
      if (v.kind === 'ask-idp') {
        const idp = await askIdp(loc, payload);
        unsafe = idp.honoured;
        detail += `; next hop ${v.nextHop.slice(0, 40)} forwarded to the IdP; ${idp.note}`;
      }
      recorder.record(caseId, !unsafe, { detail });
      if (unsafe) {
        findings.add({
          severity: 'high',
          category: 'security',
          module: t.surface === 'gateway' ? moduleOf(t.path) : 'web',
          title: `Open redirect via ${param}`,
          evidence: `${caseId} -> ${detail}`,
          expected: 'same-origin redirect, a server-chosen IdP next hop, or 400',
          actual: `redirects off-origin: ${detail}`,
          patch: '',
          prc_match: '',
        });
      }
    }
  }
  return answered;
}

export async function runRedirect(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const gatewayUrl = h.ctx.state.urls.gateways[0] ?? '';
  const gatewayOrigin = new URL(gatewayUrl).origin;
  const idpOrigins = h.keycloak ? [new URL(keycloakJwksUrl(h.ctx.state)).origin] : [];
  const authRoutes = h.routes.filter(
    (r) => r.method === 'GET' && AUTH_RE.test(r.path) && r.params.length === 0,
  );
  const gatewayReach = new ReachTally();
  let gatewayAnswered = 0;
  for (const r of authRoutes) {
    const answered = await probe(
      {
        client: h.api.base,
        surface: 'gateway',
        path: r.path,
        origin: gatewayOrigin,
        // A logout probe with the admin token would revoke it.
        headers: isSessionEnding(r.path) ? {} : h.adminHeader,
        idpOrigins,
      },
      recorder,
      findings,
      gatewayReach,
    );
    if (answered) gatewayAnswered++;
  }
  recorder.coverage(
    'gateway auth routes that answered a redirect probe',
    gatewayAnswered,
    authRoutes.length,
  );
  recordReach(recorder, 'redirect-gateway', gatewayReach);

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
  let webAnswered = 0;
  for (const path of WEB_PATHS) {
    const target = {
      client: webClient,
      surface: 'web' as const,
      path,
      origin: webOrigin,
      headers: {},
      idpOrigins,
    };
    if (await probe(target, recorder, findings)) webAnswered++;
  }
  recorder.coverage('web paths that answered a redirect probe', webAnswered, WEB_PATHS.length);
  // A run with no 3xx still shows the web sweep ran, but only if the web app answered.
  recorder.record('sec:redirect:web:swept', webAnswered > 0, {
    detail: `${webAnswered}/${WEB_PATHS.length} web paths answered; ${REDIRECT_PARAM_NAMES.length} params x ${OPEN_REDIRECT_PAYLOADS.length} payloads each`,
  });
}
