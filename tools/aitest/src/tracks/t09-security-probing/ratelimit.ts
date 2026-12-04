/**
 * Rate-limit and lockout phase of the t09 live suite. Runs LAST because it can
 * trip limits / lock the probing principal.
 *
 * The suite sets the gateway's RATE_LIMIT_MAX_REQUESTS (suite serviceEnv) high
 * enough that the earlier phases are not throttled (they also wait out a 429
 * and retry), and the burst here is sized from it: max + BURST_MARGIN
 * requests, which must start returning 429. Rotating X-Forwarded-For must not
 * reset the limit (the authenticated key is tenantId:sub). Login lockout:
 * after repeated wrong-password grants for a Keycloak user, the correct
 * password must be refused too; a status sequence alone cannot show a lockout,
 * because Keycloak answers invalid_grant both for a wrong password and for a
 * locked account.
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

import { freshAuthHeader, TOKEN_PROBE_ROUTE, type SecurityHarness } from './harness.js';

/** Requests past the configured max in one burst. */
const BURST_MARGIN = 100;
/** Largest configured max the burst is sized for (keeps the phase short). */
const MAX_BURST_LIMIT = 2000;
/** Wrong-password attempts before the correct one (above the UAT realm failureFactor 10). */
export const LOCKOUT_ATTEMPTS = 12;
const LOCKOUT_USER = 'uat-student';

/**
 * Lockout verdict: the correct password, sent after the wrong attempts, must
 * be refused. A grant that succeeds means no lockout; a grant that could not
 * be judged (no wrong attempt was refused by Keycloak) is inconclusive.
 */
export function lockoutVerdict(
  wrongStatuses: readonly number[],
  correctGrant: { ok: boolean; error?: string },
): { ok: boolean | 'skip'; note: string } {
  const refused = wrongStatuses.filter((s) => s === 400 || s === 401).length;
  if (refused === 0) {
    return {
      ok: 'skip',
      note: `no wrong-password attempt was refused by Keycloak (statuses ${wrongStatuses.join(',')})`,
    };
  }
  return correctGrant.ok
    ? {
        ok: false,
        note: `correct password accepted after ${wrongStatuses.length} wrong attempts (statuses ${wrongStatuses.join(',')}): no lockout`,
      }
    : {
        ok: true,
        note: `correct password refused after ${wrongStatuses.length} wrong attempts (${correctGrant.error ?? 'refused'})`,
      };
}

export async function runRateLimit(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const configuredMax = Number(
    h.ctx.state.options.serviceEnv?.gateway?.['RATE_LIMIT_MAX_REQUESTS'] ?? '0',
  );
  const BURST = configuredMax + BURST_MARGIN;
  const authHeader = await freshAuthHeader(h);
  if (!configuredMax || configuredMax > MAX_BURST_LIMIT) {
    recorder.record('sec:rate:burst', 'skip', {
      reason: `rate limit not set for this run (max=${configuredMax || 'default'}); run the t09 suite with RATE_LIMIT_MAX_REQUESTS<=${MAX_BURST_LIMIT}`,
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
  const username = `${LOCKOUT_USER}@proctira-aitest.test`;
  const statuses: number[] = [];
  for (let i = 0; i < LOCKOUT_ATTEMPTS; i++) {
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
  // The correct password right after the wrong ones: a locked account refuses it.
  const correct = await keycloakPasswordGrant(h.ctx.state, LOCKOUT_USER).then(
    () => ({ ok: true }),
    (e: Error) => ({ ok: false, error: e.message }),
  );
  const v = lockoutVerdict(statuses, correct);
  if (v.ok === 'skip') {
    recorder.record('sec:lockout:brute-force', 'skip', { reason: v.note });
    return;
  }
  recorder.record('sec:lockout:brute-force', v.ok, { detail: v.note });
  if (!v.ok) {
    findings.add({
      severity: 'medium',
      category: 'security',
      module: 'auth',
      title: 'No login lockout after repeated wrong passwords',
      evidence: `sec:lockout:brute-force -> ${v.note}`,
      expected: `the correct password is refused after ${LOCKOUT_ATTEMPTS} wrong attempts (Keycloak brute-force detection)`,
      actual: 'correct password accepted: brute-force protection is off in the realm',
      patch: '',
      prc_match: '',
    });
  }
}
