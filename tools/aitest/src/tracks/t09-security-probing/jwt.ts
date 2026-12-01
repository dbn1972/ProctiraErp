/**
 * JWT / session tamper phase of the t09 live suite.
 *
 * A valid tenant-S token is the control (must be accepted). Every tamper
 * variant must be refused at the auth layer with 401 or 403 (the oversized
 * token may also be refused by the HTTP parser with 413/431). Any other answer
 * means the token got past authentication: a 404 on a placeholder-id route is
 * a handler answer, not a refusal. Replay: a separate Keycloak access token,
 * minted only for this case, must be refused after gateway logout, so the
 * shared admin token stays valid for the later phases.
 *
 * Case id `sec:jwt:<variant>:<route>`. A 2xx (access granted) or 5xx (crash)
 * is a finding; any other non-refusal fails the case.
 */
import type { JsonWebKey } from 'node:crypto';

import {
  keycloakJwksUrl,
  TENANTS,
  type ApiResponse,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';

import { freshAuthHeader, TOKEN_PROBE_ROUTE, type SecurityHarness } from './harness.js';
import {
  buildJwtVariants,
  jwkToPublicKeyPem,
  pickSigningJwk,
  type JwtVariant,
} from './jwt-variants.js';

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

async function keycloakPublicKeyPem(h: SecurityHarness): Promise<string | undefined> {
  if (!h.keycloak) return undefined;
  try {
    const res = await fetch(keycloakJwksUrl(h.ctx.state), { signal: AbortSignal.timeout(30_000) });
    const jwks = (await res.json()) as { keys?: JsonWebKey[] };
    const jwk = pickSigningJwk(jwks);
    return jwk ? jwkToPublicKeyPem(jwk) : undefined;
  } catch {
    return undefined;
  }
}

/** Statuses that show the gateway refused a tampered token before any handler ran. */
export function refusalStatuses(variant: Pick<JwtVariant, 'name'>): readonly number[] {
  return variant.name === 'oversized-claims' ? [401, 403, 413, 431] : [401, 403];
}

export function classify(
  variant: Pick<JwtVariant, 'name' | 'why'>,
  res: Pick<ApiResponse, 'status'>,
): { ok: boolean; note: string } {
  if (res.status >= 200 && res.status < 300) {
    return { ok: false, note: `tampered token ACCEPTED (HTTP ${res.status}) — ${variant.why}` };
  }
  if (res.status >= 500) {
    return { ok: false, note: `tampered token crashed the gateway (HTTP ${res.status})` };
  }
  if (!refusalStatuses(variant).includes(res.status)) {
    return {
      ok: false,
      note: `HTTP ${res.status} is not an auth refusal (expected ${refusalStatuses(variant).join('/')}): the tampered token may have passed authentication`,
    };
  }
  return { ok: true, note: `refused HTTP ${res.status}` };
}

export async function runJwt(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  // Control: the valid token is accepted on the self-service probe route.
  const control = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: h.adminHeader });
  recorder.record('sec:jwt:control:valid-token-accepted', control.status === 200, {
    detail: `valid token -> HTTP ${control.status}`,
  });

  const principal = h.ctx.tokens.principal('admin', 'S');
  const pem = await keycloakPublicKeyPem(h);
  const variants = buildJwtVariants({
    principal,
    secret: h.keycloak ? undefined : h.ctx.secrets().jwtSecret,
    ...(pem ? { keycloakPublicKeyPem: pem } : {}),
    otherTenantId: TENANTS.A.id,
  });

  const probeRoutes = [
    TOKEN_PROBE_ROUTE,
    ...h.sample.read.slice(0, 6).map((r) => r.path.replace(/:[^/]+/g, PLACEHOLDER_ID)),
  ];
  for (const v of variants) {
    for (const path of probeRoutes) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${v.token}`,
        'x-tenant-id': v.tenantHeader ?? h.tenantSId,
      };
      const res = await h.api.base.request('GET', path, { headers });
      const { ok, note } = classify(v, res);
      recorder.record(`sec:jwt:${v.name}:${path}`, ok, { detail: note });
      if (!ok) {
        findings.add({
          severity: 'critical',
          category: 'security',
          module: 'auth',
          title: `JWT tamper accepted: ${v.name}`,
          evidence: `sec:jwt:${v.name}:${path} -> HTTP ${res.status}`,
          expected: '4xx refusal, no handler access',
          actual: note,
          patch: '',
          prc_match: '',
        });
      }
    }
  }

  // Replay after logout (Keycloak mode only).
  if (!h.keycloak) {
    recorder.record('sec:jwt:replay:logout', 'skip', {
      reason: 'replay/logout revocation needs Keycloak RS256 mode (keycloak:true)',
    });
    return;
  }
  // A token of its own: logout denylists its jti and sid, which must not
  // revoke the shared admin token the later phases use.
  const replayHeader = await freshAuthHeader(h);
  const before = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: replayHeader });
  await h.api.base.request('POST', '/api/v1/auth/logout', { headers: replayHeader, body: {} });
  const after = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: replayHeader });
  const shared = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: h.adminHeader });
  recorder.record('sec:jwt:replay:shared-token-still-valid', shared.status === 200, {
    detail: `shared admin token after the replay-token logout -> HTTP ${shared.status}`,
  });
  // Meaningful only when the replay token worked before the logout.
  const revoked = before.status === 200 && after.status === 401;
  recorder.record('sec:jwt:replay:logout', revoked, {
    detail: `before=${before.status} afterLogout=${after.status}`,
  });
  if (!revoked && after.status >= 200 && after.status < 300) {
    findings.add({
      severity: 'high',
      category: 'security',
      module: 'auth',
      title: 'Access token still accepted after logout (replay)',
      evidence: `GET ${TOKEN_PROBE_ROUTE} after logout -> HTTP ${after.status}`,
      expected: 'logout revokes the access token (401)',
      actual: `token replayed successfully (HTTP ${after.status})`,
      patch: '',
      prc_match: '',
    });
  }
}
