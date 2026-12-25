/**
 * PRC-L313: the unwrapped PHI root key is re-resolved through KMS on a 1-hour
 * TTL (owner decision 2026-11-21). The key is re-unwrapped once half the TTL
 * has passed (retried in the background); a key KMS has not re-confirmed
 * within the TTL is refused, so disabling the KMS key (break-glass) stops PHI
 * encrypt/decrypt within an hour without a restart.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ensurePhiEnvelopeProvider,
  KmsPhiEnvelopeProvider,
  LocalStubPhiKmsClient,
  PHI_ROOT_KEY_TTL_MS,
  PhiEnvelopeMisconfiguredError,
  refreshPhiRootKeyIfDue,
  resetPhiEnvelopeProviderForTests,
  setPhiEnvelopeProviderForTests,
  type PhiKmsClient,
} from './phi-envelope.js';

const ROOT = Buffer.from('r'.repeat(32));

/** Stub KMS whose decrypt can be switched off (a disabled CMK / revoked grant). */
function switchableKms() {
  const stub = new LocalStubPhiKmsClient('ttl-test');
  const wrapped = stub.wrapRootKey(ROOT);
  const state = { enabled: true, calls: 0 };
  const client: PhiKmsClient = {
    async decrypt(params) {
      state.calls += 1;
      if (!state.enabled) throw new Error('DisabledException: key is disabled');
      return stub.decrypt(params);
    },
  };
  return { client, wrapped, state };
}

function providerAt(clock: { now: number }) {
  const kms = switchableKms();
  const provider = new KmsPhiEnvelopeProvider(kms.client, 'alias/phi', kms.wrapped, {
    kind: 'kms',
    keyVersion: 'k1',
    now: () => clock.now,
  });
  return { provider, kms };
}

afterEach(() => {
  resetPhiEnvelopeProviderForTests();
  vi.useRealTimers();
});

describe('PRC-L313 PHI root key TTL', () => {
  it('the TTL is one hour', () => {
    expect(PHI_ROOT_KEY_TTL_MS).toBe(60 * 60 * 1000);
  });

  it('re-unwraps through KMS once half the TTL has passed', async () => {
    const clock = { now: 0 };
    const { provider, kms } = providerAt(clock);
    await provider.unwrapRootKey();
    setPhiEnvelopeProviderForTests(provider);
    expect(kms.state.calls).toBe(1);

    clock.now = PHI_ROOT_KEY_TTL_MS / 2 - 1;
    expect(await refreshPhiRootKeyIfDue()).toBe(false);
    expect(kms.state.calls).toBe(1);

    clock.now = PHI_ROOT_KEY_TTL_MS / 2;
    expect(await refreshPhiRootKeyIfDue()).toBe(true);
    expect(kms.state.calls).toBe(2);

    // The refreshed key is valid for a full TTL from the refresh.
    clock.now = PHI_ROOT_KEY_TTL_MS + PHI_ROOT_KEY_TTL_MS / 4;
    expect(provider.resolveRootKey().equals(ROOT)).toBe(true);
  });

  it('keeps the cached key when a refresh fails inside the TTL', async () => {
    const clock = { now: 0 };
    const { provider, kms } = providerAt(clock);
    await provider.unwrapRootKey();
    setPhiEnvelopeProviderForTests(provider);
    kms.state.enabled = false;
    clock.now = PHI_ROOT_KEY_TTL_MS / 2;
    await expect(refreshPhiRootKeyIfDue()).rejects.toThrow(/DisabledException/);
    clock.now = PHI_ROOT_KEY_TTL_MS - 1;
    expect(provider.resolveRootKey().equals(ROOT)).toBe(true);
  });

  it('refuses a root key KMS has not re-confirmed within the TTL (break-glass)', async () => {
    const clock = { now: 0 };
    const { provider, kms } = providerAt(clock);
    await provider.unwrapRootKey();
    kms.state.enabled = false;
    clock.now = PHI_ROOT_KEY_TTL_MS;
    expect(() => provider.resolveRootKey()).toThrow(PhiEnvelopeMisconfiguredError);
    // Once KMS answers again, the key is usable after the next refresh.
    kms.state.enabled = true;
    await provider.unwrapRootKey();
    expect(provider.resolveRootKey().equals(ROOT)).toBe(true);
  });

  it('ensurePhiEnvelopeProvider refreshes the key in the background without a restart', async () => {
    vi.useFakeTimers();
    const kms = switchableKms();
    const env = {
      NODE_ENV: 'test',
      PHI_ENVELOPE_PROVIDER: 'kms',
      PHI_KMS_KEY_ID: 'alias/phi',
      PHI_KMS_WRAPPED_ROOT_KEY: kms.wrapped,
    } as NodeJS.ProcessEnv;
    const provider = await ensurePhiEnvelopeProvider(env, { kmsClient: kms.client });
    expect(kms.state.calls).toBe(1);

    await vi.advanceTimersByTimeAsync(PHI_ROOT_KEY_TTL_MS / 2 + PHI_ROOT_KEY_TTL_MS / 12);
    expect(kms.state.calls).toBe(2);

    await vi.advanceTimersByTimeAsync(PHI_ROOT_KEY_TTL_MS * 2);
    expect(kms.state.calls).toBeGreaterThanOrEqual(5);
    expect(provider?.resolveRootKey().equals(ROOT)).toBe(true);
  });

  it('stops serving the key within the TTL after KMS is disabled (background refresh fails)', async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kms = switchableKms();
    const env = {
      NODE_ENV: 'test',
      PHI_ENVELOPE_PROVIDER: 'kms',
      PHI_KMS_KEY_ID: 'alias/phi',
      PHI_KMS_WRAPPED_ROOT_KEY: kms.wrapped,
    } as NodeJS.ProcessEnv;
    const provider = await ensurePhiEnvelopeProvider(env, { kmsClient: kms.client });
    kms.state.enabled = false;
    await vi.advanceTimersByTimeAsync(PHI_ROOT_KEY_TTL_MS);
    expect(() => provider?.resolveRootKey()).toThrow(PhiEnvelopeMisconfiguredError);
    expect(errors).toHaveBeenCalled();
    // The log names the failure, never key material.
    for (const call of errors.mock.calls) {
      expect(String(call[0])).not.toContain(ROOT.toString('base64'));
    }
    errors.mockRestore();
  });
});
