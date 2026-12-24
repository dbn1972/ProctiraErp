import { describe, expect, it } from 'vitest';
import {
  CLIENT_IP_HEADER,
  CLIENT_IP_SIGNATURE_HEADER,
  signedClientIpHeaders,
  verifiedForwardedClientIp,
} from './client-ip-forwarding.js';

const KEY = 'a'.repeat(64);
const NOW = 1_800_000_000_000;

describe('signed client IP forwarding (X3 B1)', () => {
  it('a signed IP verifies under the same key', () => {
    const headers = signedClientIpHeaders(KEY, '198.51.100.7', NOW);
    expect(headers[CLIENT_IP_HEADER]).toBe('198.51.100.7');
    expect(verifiedForwardedClientIp(KEY, headers, NOW)).toBe('198.51.100.7');
    const v6 = signedClientIpHeaders(KEY, '2001:db8::1', NOW);
    expect(verifiedForwardedClientIp(KEY, v6, NOW)).toBe('2001:db8::1');
  });

  it('nothing is signed without a usable key or with a non-IP value', () => {
    expect(signedClientIpHeaders(undefined, '198.51.100.7', NOW)).toEqual({});
    expect(signedClientIpHeaders('short', '198.51.100.7', NOW)).toEqual({});
    expect(signedClientIpHeaders(KEY, 'not-an-ip', NOW)).toEqual({});
    expect(signedClientIpHeaders(KEY, '', NOW)).toEqual({});
  });

  it('rejects a changed IP, another key, a stale timestamp and malformed or duplicated headers', () => {
    const headers = signedClientIpHeaders(KEY, '198.51.100.7', NOW);
    expect(
      verifiedForwardedClientIp(KEY, { ...headers, [CLIENT_IP_HEADER]: '198.51.100.8' }, NOW),
    ).toBeNull();
    expect(verifiedForwardedClientIp('b'.repeat(64), headers, NOW)).toBeNull();
    expect(verifiedForwardedClientIp(undefined, headers, NOW)).toBeNull();
    expect(verifiedForwardedClientIp(KEY, headers, NOW + 301_000)).toBeNull();
    expect(verifiedForwardedClientIp(KEY, headers, NOW - 301_000)).toBeNull();
    expect(verifiedForwardedClientIp(KEY, headers, NOW + 299_000)).toBe('198.51.100.7');
    expect(
      verifiedForwardedClientIp(KEY, { ...headers, [CLIENT_IP_SIGNATURE_HEADER]: 'v1=abc' }, NOW),
    ).toBeNull();
    expect(
      verifiedForwardedClientIp(
        KEY,
        { ...headers, [CLIENT_IP_HEADER]: ['198.51.100.7', '198.51.100.7'] },
        NOW,
      ),
    ).toBeNull();
    expect(verifiedForwardedClientIp(KEY, { [CLIENT_IP_HEADER]: '198.51.100.7' }, NOW)).toBeNull();
  });
});
