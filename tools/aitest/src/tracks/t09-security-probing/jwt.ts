/**
 * JWT / session tamper phase of the t09 live suite.
 *
 * A valid tenant-S token is the control (must be accepted). Every tamper
 * variant must be refused with a 4xx and must not reach a handler (no 2xx, no
 * 5xx crash). Replay: a Keycloak access token reused after gateway logout must
 * then be refused.
 *
 * Case id `sec:jwt:<variant>:<route>`. A 2xx (access granted) or 5xx (crash)
 * is a finding; any 4xx refusal passes.
 */
import type { JsonWebKey } from 'node:crypto';

import {
  keycloakJwksUrl,
  TENANTS,
  type ApiResponse,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';

import { TOKEN_PROBE_ROUTE, type SecurityHarness } from './harness.js';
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

function classify(variant: JwtVariant, res: ApiResponse): { ok: boolean; note: string } {
  if (res.status >= 200 && res.status < 300) {
    return { ok: false, note: `tampered token ACCEPTED (HTTP ${res.status}) — ${variant.why}` };
  }
  if (res.status >= 500) {
    return { ok: false, note: `tampered token crashed the gateway (HTTP ${res.status})` };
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
  const before = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: h.adminHeader });
  await h.api.base.request('POST', '/api/v1/auth/logout', { headers: h.adminHeader, body: {} });
  const after = await h.api.base.request('GET', TOKEN_PROBE_ROUTE, { headers: h.adminHeader });
  const revoked = after.status === 401;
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
