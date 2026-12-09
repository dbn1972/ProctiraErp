/**
 * AI test program t14 (mutation testing): kills surviving mutants in the
 * gateway Keycloak verifier and the password-throttle bucket store. Each case
 * pins one security decision the existing tests left unchecked: signature,
 * alg, issuer, exp/nbf boundaries, audience forms, config loading, kid-less
 * key lookup, and lock retention when the bucket map is over its cap.
 */
import { generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { MemoryPasswordThrottleState } from './password-throttle.js';
import {
  KeycloakJwksClient,
  loadKeycloakAuthConfig,
  verifyKeycloakAccessToken,
  type KeycloakAuthConfig,
} from './verify.js';

const ISSUER = 'http://localhost:8180/realms/proctira';
const NOW = 1_700_000_000;
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = (k: typeof rsa.privateKey) => k.export({ type: 'pkcs1', format: 'pem' }).toString();
const jwk = rsa.publicKey.export({ format: 'jwk' });

const config: KeycloakAuthConfig = {
  issuer: ISSUER,
  clientId: 'proctira-gateway',
  realm: 'proctira',
  jwksUri: `${ISSUER}/protocol/openid-connect/certs`,
};

function token(
  payload: Record<string, unknown>,
  o: { key?: string; alg?: string; kid?: string | null } = {},
): string {
  const header: Record<string, unknown> = { alg: o.alg ?? 'RS256', typ: 'JWT' };
  if (o.kid !== null) header['kid'] = o.kid ?? 'k1';
  const signed = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(
    JSON.stringify(payload),
  ).toString('base64url')}`;
  const signature = sign('RSA-SHA256', Buffer.from(signed), o.key ?? pem(rsa.privateKey));
  return `${signed}.${signature.toString('base64url')}`;
}

const claims = (extra: Record<string, unknown> = {}) => ({
  sub: 'kc-user',
  iss: ISSUER,
  exp: NOW + 300,
  azp: 'proctira-gateway',
  ...extra,
});

const jwks = (keys: unknown[] = [{ ...jwk, kid: 'k1', kty: 'RSA' }]) =>
  new KeycloakJwksClient(config.jwksUri, async () => new Response(JSON.stringify({ keys })));

const verify = (t: string, c: KeycloakAuthConfig = config, client = jwks()) =>
  verifyKeycloakAccessToken(t, c, client, NOW);

describe('t14 Keycloak verifier: signature, alg, issuer, time claims', () => {
  it('refuses a token signed by a key outside the JWKS', async () => {
    await expect(verify(token(claims(), { key: pem(other.privateKey) }))).rejects.toThrow(
      /Invalid Keycloak token signature/,
    );
  });

  it('refuses any header alg other than RS256 even with a valid RS256 signature', async () => {
    await expect(verify(token(claims(), { alg: 'RS512' }))).rejects.toThrow(
      /Unsupported Keycloak alg/,
    );
  });

  it('refuses a wrong issuer on an otherwise valid, unexpired token', async () => {
    await expect(verify(token(claims({ iss: `${ISSUER}-other` })))).rejects.toThrow(
      /issuer mismatch/,
    );
  });

  it('refuses exp equal to now and a missing exp', async () => {
    await expect(verify(token(claims({ exp: NOW })))).rejects.toThrow(/expired/);
    await expect(verify(token(claims({ exp: undefined })))).rejects.toThrow(/expired/);
    await expect(verify(token(claims({ exp: NOW + 1 })))).resolves.toMatchObject({ exp: NOW + 1 });
  });

  it('allows nbf up to 30 s ahead, refuses beyond, and accepts a token without nbf', async () => {
    await expect(verify(token(claims({ nbf: NOW + 30 })))).resolves.toBeTruthy();
    await expect(verify(token(claims({ nbf: NOW + 31 })))).rejects.toThrow(/not yet valid/);
    await expect(verify(token(claims({ nbf: NOW - 3600 })))).resolves.toBeTruthy();
  });
});

describe('t14 Keycloak verifier: audience', () => {
  it('refuses a token with neither aud nor azp naming the gateway', async () => {
    await expect(verify(token(claims({ azp: 'other-app' })))).rejects.toThrow(/audience mismatch/);
    await expect(verify(token(claims({ azp: 'other-app', aud: ['account'] })))).rejects.toThrow(
      /audience mismatch/,
    );
  });

  it('accepts the gateway in an aud array and a trimmed configured audience', async () => {
    await expect(
      verify(token(claims({ azp: 'other-app', aud: ['account', 'proctira-gateway'] }))),
    ).resolves.toBeTruthy();
    await expect(
      verify(token(claims({ azp: 'other-app', aud: 'proctira-api' })), {
        ...config,
        audience: '  proctira-api ',
      }),
    ).resolves.toBeTruthy();
  });
});

describe('t14 Keycloak JWKS key lookup without kid', () => {
  it('uses the only key when the token has no kid', async () => {
    await expect(verify(token(claims(), { kid: null }))).resolves.toBeTruthy();
  });

  it('refuses a kid-less token when the JWKS has more than one key', async () => {
    const two = jwks([
      { ...jwk, kid: 'k1', kty: 'RSA' },
      { ...other.publicKey.export({ format: 'jwk' }), kid: 'k2', kty: 'RSA' },
    ]);
    await expect(verify(token(claims(), { kid: null }), config, two)).rejects.toThrow(
      /Unknown Keycloak signing key/,
    );
  });
});

describe('t14 loadKeycloakAuthConfig', () => {
  it('needs both issuer and client id', () => {
    expect(loadKeycloakAuthConfig({ KEYCLOAK_ISSUER: ISSUER })).toBeUndefined();
    expect(loadKeycloakAuthConfig({ KEYCLOAK_CLIENT_ID: 'c' })).toBeUndefined();
  });

  it('derives the JWKS URI, trims the audience and honours an explicit JWKS URI', () => {
    expect(
      loadKeycloakAuthConfig({
        KEYCLOAK_ISSUER: `${ISSUER}/`,
        KEYCLOAK_CLIENT_ID: 'c',
        KEYCLOAK_AUDIENCE: ' api ',
      }),
    ).toEqual({
      issuer: `${ISSUER}/`,
      clientId: 'c',
      realm: 'proctira',
      audience: 'api',
      jwksUri: `${ISSUER}/protocol/openid-connect/certs`,
    });
    const explicit = loadKeycloakAuthConfig({
      KEYCLOAK_ISSUER: ISSUER,
      KEYCLOAK_CLIENT_ID: 'c',
      KEYCLOAK_AUDIENCE: '   ',
      KEYCLOAK_JWKS_URI: 'https://jwks.test/certs',
    });
    expect(explicit?.jwksUri).toBe('https://jwks.test/certs');
    expect(explicit).not.toHaveProperty('audience');
  });
});

describe('t14 password throttle: eviction keeps locked buckets', () => {
  it('drops idle buckets before a locked one when over the key cap', async () => {
    let now = 1_000_000;
    const state = new MemoryPasswordThrottleState({ maxTrackedKeys: 2, now: () => now });
    await state.recordFailure('locked-user', 1, 60_000, 600_000);
    await state.recordFailure('idle-user', 5, 60_000, 600_000);
    now += 120_000; // idle-user's failure is now outside the window
    await state.recordFailure('new-user', 5, 60_000, 600_000);
    expect(await state.lockRemainingMs('locked-user')).toBe(480_000);
  });
});
