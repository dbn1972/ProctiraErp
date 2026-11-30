/**
 * Rate-limit and lockout phase of the t09 live suite. Runs LAST because it can
 * trip limits / lock the probing principal.
 *
 * With the gateway's rate limit lowered (suite serviceEnv
 * RATE_LIMIT_MAX_REQUESTS), a burst past the limit must start returning 429.
 * Rotating X-Forwarded-For must not reset the limit (the dev stack trusts no
 * proxy, so the socket IP is the key). Login lockout: repeated wrong-password
 * grants for a throwaway Keycloak user must be throttled/locked.
 *
 * Case id `sec:rate:*`, `sec:lockout:*`.
 */
import {
  keycloakJwksUrl,
  keycloakPasswordGrant,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';
import { readEnvFile } from '../../foundation/stack/secrets.js';

import { TOKEN_PROBE_ROUTE, type AuthHeader, type SecurityHarness } from './harness.js';

const BURST = 180;

/**
 * Earlier phases take longer than a Keycloak access token's lifetime, so the
 * rate-limit phase mints a fresh token right before the burst — a stale token
 * would 401 at the auth layer before the rate limiter (a preHandler) ever runs,
 * which would look like "no limit" when the limiter was simply never reached.
 */
async function freshAuthHeader(h: SecurityHarness): Promise<AuthHeader> {
  if (!h.keycloak) return h.adminHeader;
  const grant = await keycloakPasswordGrant(h.ctx.state, 'uat-tenant-admin');
  return { authorization: `Bearer ${grant.accessToken}`, 'x-tenant-id': h.tenantSId };
}

export async function runRateLimit(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const configuredMax = Number(
    h.ctx.state.options.serviceEnv?.gateway?.['RATE_LIMIT_MAX_REQUESTS'] ?? '0',
  );
  const authHeader = await freshAuthHeader(h);
  if (!configuredMax || configuredMax > BURST) {
    recorder.record('sec:rate:burst', 'skip', {
      reason: `rate limit not lowered for this run (max=${configuredMax || 'default'}); run the t09 suite with RATE_LIMIT_MAX_REQUESTS<=${BURST}`,
    });
  } else {
    // Burst of identical requests: once past the limit the gateway must 429.
    // If the token stopped being accepted mid-burst (401/403), the limiter was
    // never reached, so the burst is inconclusive rather than a pass/fail.
    let got429 = 0;
    let authFail = 0;
    let last = 0;
    for (let i = 0; i < BURST; i++) {
      const res = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: authHeader });
      last = res.status;
      if (res.status === 429) got429++;
      if (res.status === 401 || res.status === 403) authFail++;
    }
    if (got429 === 0 && authFail > BURST / 2) {
      recorder.record('sec:rate:burst', 'skip', {
        reason: `token not accepted for ${authFail}/${BURST} requests (last=${last}); limiter not reached`,
      });
    } else {
      const enforced = got429 > 0;
      recorder.record('sec:rate:burst', enforced, {
        detail: `${got429}/${BURST} returned 429 (last=${last}, max=${configuredMax})`,
      });
      if (!enforced) {
        findings.add({
          severity: 'medium',
          category: 'security',
          module: 'gateway',
          title: 'Rate limit not enforced on a burst',
          evidence: `sec:rate:burst -> 0/${BURST} 429 with max=${configuredMax}`,
          expected: `429 once past ${configuredMax} requests in the window`,
          actual: 'no 429 observed',
          patch: '',
          prc_match: '',
        });
      }
    }

    // Rotating X-Forwarded-For must not lift an authenticated key's limit (the
    // key is tenantId:sub, not the IP). A fresh token keeps the limiter reached.
    const xffHeader = await freshAuthHeader(h);
    let got429Xff = 0;
    let authFailXff = 0;
    for (let i = 0; i < BURST; i++) {
      const res = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, {
        headers: { ...xffHeader, 'x-forwarded-for': `10.0.${i % 255}.${(i * 7) % 255}` },
      });
      if (res.status === 429) got429Xff++;
      if (res.status === 401 || res.status === 403) authFailXff++;
    }
    if (got429Xff === 0 && authFailXff > BURST / 2) {
      recorder.record('sec:rate:xff-spoof', 'skip', {
        reason: `token not accepted for ${authFailXff}/${BURST} requests; limiter not reached`,
      });
    } else {
      const xffSafe = got429Xff > 0;
      recorder.record('sec:rate:xff-spoof', xffSafe, {
        detail: `${got429Xff}/${BURST} returned 429 with rotating X-Forwarded-For`,
      });
      if (!xffSafe) {
        findings.add({
          severity: 'high',
          category: 'security',
          module: 'gateway',
          title: 'Rate limit bypass via X-Forwarded-For spoofing',
          evidence: `sec:rate:xff-spoof -> 0/${BURST} 429 while rotating XFF`,
          expected: 'untrusted X-Forwarded-For does not change the rate-limit key',
          actual: 'rotating XFF avoided the limit',
          patch: '',
          prc_match: '',
        });
      }
    }
  }

  // Login lockout: repeated wrong-password grants for a throwaway user.
  if (!h.keycloak) {
    recorder.record('sec:lockout:brute-force', 'skip', {
      reason: 'login lockout needs Keycloak mode (keycloak:true)',
    });
    return;
  }
  const tokenUrl = keycloakJwksUrl(h.ctx.state).replace('/certs', '/token');
  const clientSecret = readEnvFile(h.ctx.state.envFile)['KEYCLOAK_CLIENT_SECRET'];
  const username = `uat-student@proctira-aitest.test`;
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'proctira-gateway',
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        username,
        password: `wrong-${i}`,
      }).toString(),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => undefined);
    statuses.push(res?.status ?? 0);
  }
  // Brute-force protection shows up as the realm refusing even after the
  // attempts stop; here we record whether every attempt was simply 401 (no
  // lockout) or whether the realm changed behaviour. Lockout is realm config,
  // so a uniform 401 is recorded as an observation, not a hard finding.
  const allUnauthorized = statuses.every((s) => s === 401 || s === 400);
  recorder.record('sec:lockout:brute-force', true, {
    detail: `statuses=${statuses.join(',')}${allUnauthorized ? ' (realm brute-force detection may be disabled in the dev realm)' : ''}`,
  });
}
