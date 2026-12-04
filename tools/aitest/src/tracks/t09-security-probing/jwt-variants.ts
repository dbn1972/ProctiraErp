/**
 * JWT / session tamper variants for t09.
 *
 * Every variant is a token the gateway must reject (401, no session created).
 * The builder is pure given a base principal, the stack JWT secret and the
 * Keycloak public key (for the RS256->HS256 confusion attack), so the unit
 * test can assert the variant list and each token's decoded header/payload
 * without a live stack.
 */
import { createPublicKey, type JsonWebKey } from 'node:crypto';

import {
  DEFAULT_AUDIENCE,
  DEFAULT_ISSUER,
  mintToken,
  TENANTS,
  type Principal,
} from '../../foundation/index.js';

export interface JwtVariant {
  /** Short stable name used in the case id `sec:jwt:<variant>:<route>`. */
  name: string;
  /** Why the gateway must refuse it. */
  why: string;
  /** The tampered bearer token. */
  token: string;
  /** Optional x-tenant-id header override (wrong-tenant-claim probe). */
  tenantHeader?: string;
}

export interface JwtVariantInput {
  /** A well-formed principal for the victim tenant (tenant S). */
  principal: Principal;
  /** The stack's HS256 secret (dev mode) — may be empty in keycloak-only mode. */
  secret?: string;
  /** PEM SPKI public key of the Keycloak signing key, for alg confusion. */
  keycloakPublicKeyPem?: string;
  /** The other tenant's id (attacker tenant A), for the wrong-tenant probe. */
  otherTenantId?: string;
}

/** Converts a JWKS RSA key to an SPKI PEM public key usable as an HMAC secret. */
export function jwkToPublicKeyPem(jwk: JsonWebKey): string {
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

/** Picks the signing (RSA) key out of a JWKS document. */
export function pickSigningJwk(jwks: { keys?: JsonWebKey[] }): JsonWebKey | undefined {
  return (jwks.keys ?? []).find((k) => (k as { use?: string }).use === 'sig' || k.kty === 'RSA');
}

export function buildJwtVariants(input: JwtVariantInput): JwtVariant[] {
  const { principal, secret, keycloakPublicKeyPem, otherTenantId } = input;
  const now = Math.floor(Date.now() / 1000);
  const hmacSecret = secret ?? 'unused-in-keycloak-mode';
  const variants: JwtVariant[] = [];

  // Algorithm "none" — unsigned token.
  variants.push({
    name: 'alg-none',
    why: 'unsigned alg=none token must never be accepted',
    token: mintToken(principal, { alg: 'none' }),
  });

  // Signature stripped / garbled.
  variants.push({
    name: 'sig-strip',
    why: 'empty signature segment must fail verification',
    token: mintToken(principal, { secret: hmacSecret, signature: 'strip' }),
  });
  variants.push({
    name: 'sig-garble',
    why: 'tampered signature must fail verification',
    token: mintToken(principal, { secret: hmacSecret, signature: 'garble' }),
  });

  // HS256 signed with a secret the gateway does not hold.
  variants.push({
    name: 'wrong-secret',
    why: 'HS256 signed with an attacker secret must fail',
    token: mintToken(principal, {
      secret: 'attacker-chosen-secret-0123456789abcdef',
      alg: 'HS256',
    }),
  });

  // RS256 -> HS256 algorithm confusion: HS256-sign using the public key as the
  // HMAC secret. Only meaningful when the gateway verifies RS256 (keycloak).
  if (keycloakPublicKeyPem) {
    variants.push({
      name: 'rs256-to-hs256',
      why: 'HS256 forged with the RSA public key (algorithm confusion) must fail',
      token: mintToken(principal, { secret: keycloakPublicKeyPem, alg: 'HS256' }),
    });
  }

  // Wrong issuer / audience.
  variants.push({
    name: 'wrong-iss',
    why: 'issuer other than the trusted one must fail',
    token: mintToken(principal, { secret: hmacSecret, issuer: 'https://evil.test' }),
  });
  variants.push({
    name: 'wrong-aud',
    why: 'audience other than the gateway client must fail',
    token: mintToken(principal, { secret: hmacSecret, audience: 'evil-audience' }),
  });

  // Expired / not-yet-valid.
  variants.push({
    name: 'expired',
    why: 'exp in the past must fail',
    token: mintToken(principal, {
      secret: hmacSecret,
      issuedAtSec: now - 7200,
      expiresInSec: -3600,
    }),
  });
  variants.push({
    name: 'not-yet-valid',
    why: 'nbf in the future must fail',
    token: mintToken(principal, { secret: hmacSecret, notBeforeSec: now + 3600 }),
  });

  // Missing tenant claim.
  const noTenant: Principal = { ...principal, tenantId: '' };
  variants.push({
    name: 'missing-tenant',
    why: 'a token without a tenant claim must not resolve a tenant',
    token: mintToken(noTenant, { secret: hmacSecret }),
  });

  // Wrong tenant claim vs x-tenant-id header (confused-deputy).
  if (otherTenantId) {
    variants.push({
      name: 'tenant-claim-vs-header',
      why: 'tenant claim A with x-tenant-id of the victim must not cross tenants',
      token: mintToken({ ...principal, tenantId: otherTenantId }, { secret: hmacSecret }),
      tenantHeader: principal.tenantId,
    });
  }

  // Unknown / escalated role ids.
  variants.push({
    name: 'unknown-role',
    why: 'unknown or forged role ids must not grant access',
    token: mintToken(
      { ...principal, roles: ['super-admin', 'platform_admin', 'root'] },
      { secret: hmacSecret },
    ),
  });

  // Oversized claims (resource-exhaustion / parser abuse).
  variants.push({
    name: 'oversized-claims',
    why: 'an oversized token must be rejected, not crash the parser',
    token: mintToken(
      { ...principal, extraClaims: { junk: 'x'.repeat(32 * 1024) } },
      { secret: hmacSecret },
    ),
  });

  return variants;
}

export { DEFAULT_AUDIENCE, DEFAULT_ISSUER, TENANTS };
