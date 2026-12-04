import { generateKeyPairSync, type JsonWebKey } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { decodeToken, type Principal } from '../../foundation/index.js';
import { buildJwtVariants, jwkToPublicKeyPem, pickSigningJwk } from './jwt-variants.js';

const principal: Principal = {
  sub: 'aitest-admin-s',
  tenantId: '00000000-0000-4000-8000-00000000a501',
  roles: ['admin'],
};

describe('t09 JWT variant builder', () => {
  const variants = buildJwtVariants({
    principal,
    secret: 'stack-secret-value-for-tests-0123456789',
    otherTenantId: '00000000-0000-4000-8000-000000000001',
  });

  it('produces the full tamper set with unique names', () => {
    const names = variants.map((v) => v.name);
    for (const expected of [
      'alg-none',
      'sig-strip',
      'sig-garble',
      'wrong-secret',
      'wrong-iss',
      'wrong-aud',
      'expired',
      'not-yet-valid',
      'missing-tenant',
      'tenant-claim-vs-header',
      'unknown-role',
      'oversized-claims',
    ]) {
      expect(names, expected).toContain(expected);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('alg-none token has header alg none and an empty signature', () => {
    const v = variants.find((x) => x.name === 'alg-none')!;
    const { header } = decodeToken(v.token);
    expect(header['alg']).toBe('none');
    expect(v.token.endsWith('.')).toBe(true);
  });

  it('expired token has exp in the past and not-yet-valid has a future nbf', () => {
    const now = Math.floor(Date.now() / 1000);
    const exp = decodeToken(variants.find((x) => x.name === 'expired')!.token).payload;
    expect(Number(exp['exp'])).toBeLessThan(now);
    const nbf = decodeToken(variants.find((x) => x.name === 'not-yet-valid')!.token).payload;
    expect(Number(nbf['nbf'])).toBeGreaterThan(now);
  });

  it('wrong-iss / wrong-aud carry the hostile values', () => {
    expect(decodeToken(variants.find((x) => x.name === 'wrong-iss')!.token).payload['iss']).toBe(
      'https://evil.test',
    );
    expect(decodeToken(variants.find((x) => x.name === 'wrong-aud')!.token).payload['aud']).toBe(
      'evil-audience',
    );
  });

  it('tenant-claim-vs-header mismatches the claim and the header', () => {
    const v = variants.find((x) => x.name === 'tenant-claim-vs-header')!;
    expect(decodeToken(v.token).payload['tenantId']).toBe('00000000-0000-4000-8000-000000000001');
    expect(v.tenantHeader).toBe(principal.tenantId);
  });

  it('adds the RS256->HS256 confusion variant only when a public key is given', () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const pem = jwkToPublicKeyPem(jwk);
    expect(pem).toContain('BEGIN PUBLIC KEY');
    const withPem = buildJwtVariants({ principal, secret: 's', keycloakPublicKeyPem: pem });
    expect(withPem.map((v) => v.name)).toContain('rs256-to-hs256');
    expect(variants.map((v) => v.name)).not.toContain('rs256-to-hs256');
  });

  it('pickSigningJwk prefers an RSA / sig key', () => {
    expect(
      pickSigningJwk({ keys: [{ kty: 'oct' } as JsonWebKey, { kty: 'RSA' } as JsonWebKey] })?.kty,
    ).toBe('RSA');
    expect(pickSigningJwk({ keys: [] })).toBeUndefined();
  });
});
