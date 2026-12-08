/**
 * PR A T1.1 — provider API base-URL overrides (UAT emulators) must never silently
 * redirect real provider credentials in production.
 */
import { describe, expect, it } from 'vitest';

import {
  isProviderEmulatorOverride,
  ProviderBaseUrlOverrideRefused,
  resolveProviderApiBaseUrl,
} from './provider-base-url-policy.js';

const REAL = 'https://api.razorpay.com/v1';
const EMU = 'http://razorpay-emulator:4000/v1';

describe('resolveProviderApiBaseUrl', () => {
  it('returns the real provider default when the override is unset or blank', () => {
    expect(resolveProviderApiBaseUrl({}, 'RAZORPAY_API_BASE_URL', REAL)).toBe(REAL);
    expect(
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'production', RAZORPAY_API_BASE_URL: '   ' },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toBe(REAL);
  });

  it('honours the override outside production and strips trailing slashes', () => {
    expect(
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'development', RAZORPAY_API_BASE_URL: ` ${EMU}/ ` },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toBe(EMU);
    expect(
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'test', RAZORPAY_API_BASE_URL: EMU },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toBe(EMU);
  });

  it('fails closed in production without ALLOW_PROVIDER_EMULATORS', () => {
    expect(() =>
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'production', RAZORPAY_API_BASE_URL: EMU },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toThrow(ProviderBaseUrlOverrideRefused);
    expect(() =>
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'production', RAZORPAY_API_BASE_URL: EMU, ALLOW_PROVIDER_EMULATORS: '0' },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toThrow(/ALLOW_PROVIDER_EMULATORS/);
  });

  it('fails closed when NODE_ENV is unset or unknown (production-like)', () => {
    expect(() =>
      resolveProviderApiBaseUrl({ RAZORPAY_API_BASE_URL: EMU }, 'RAZORPAY_API_BASE_URL', REAL),
    ).toThrow(ProviderBaseUrlOverrideRefused);
    expect(() =>
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'staging', RAZORPAY_API_BASE_URL: EMU },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toThrow(ProviderBaseUrlOverrideRefused);
  });

  it('allows the override in production only with the explicit flag', () => {
    expect(
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'production', RAZORPAY_API_BASE_URL: EMU, ALLOW_PROVIDER_EMULATORS: '1' },
        'RAZORPAY_API_BASE_URL',
        REAL,
      ),
    ).toBe(EMU);
  });

  it('rejects a value that is not an http(s) URL', () => {
    for (const bad of ['ftp://x/y', 'not a url', 'file:///etc/passwd']) {
      expect(() =>
        resolveProviderApiBaseUrl(
          { NODE_ENV: 'development', MSG91_API_BASE_URL: bad },
          'MSG91_API_BASE_URL',
          'https://control.msg91.com/api/v5',
        ),
      ).toThrow(/MSG91_API_BASE_URL/);
    }
  });

  it('never puts the override value in the error message', () => {
    const secretish = 'http://user:hunter2@evil.example/v1';
    let message = '';
    try {
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'production', RAZORPAY_API_BASE_URL: secretish },
        'RAZORPAY_API_BASE_URL',
        REAL,
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('RAZORPAY_API_BASE_URL');
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('evil.example');

    let badUrlMessage = '';
    try {
      resolveProviderApiBaseUrl(
        { NODE_ENV: 'development', RAZORPAY_API_BASE_URL: 'gopher://hunter2' },
        'RAZORPAY_API_BASE_URL',
        REAL,
      );
    } catch (error) {
      badUrlMessage = (error as Error).message;
    }
    expect(badUrlMessage).toContain('RAZORPAY_API_BASE_URL');
    expect(badUrlMessage).not.toContain('hunter2');
  });
});

describe('isProviderEmulatorOverride', () => {
  it('is true only when the variable holds a non-blank value', () => {
    expect(isProviderEmulatorOverride({}, 'FCM_API_BASE_URL')).toBe(false);
    expect(isProviderEmulatorOverride({ FCM_API_BASE_URL: ' ' }, 'FCM_API_BASE_URL')).toBe(false);
    expect(isProviderEmulatorOverride({ FCM_API_BASE_URL: EMU }, 'FCM_API_BASE_URL')).toBe(true);
  });
});
