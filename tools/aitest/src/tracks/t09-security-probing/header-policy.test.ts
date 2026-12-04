import { describe, expect, it } from 'vitest';
import {
  checkCookieFlags,
  checkCorsResponse,
  checkSecurityHeaders,
  parseSetCookie,
} from './header-policy.js';

describe('t09 header / cookie / CORS policy', () => {
  it('flags a missing nosniff and a leaking X-Powered-By on the gateway', () => {
    const v = checkSecurityHeaders(
      { 'x-powered-by': 'Express' },
      { surface: 'gateway', production: false },
    );
    expect(v.map((x) => x.header)).toEqual(
      expect.arrayContaining(['X-Content-Type-Options', 'X-Powered-By']),
    );
  });

  it('passes a well-formed gateway response', () => {
    const v = checkSecurityHeaders(
      { 'x-content-type-options': 'nosniff' },
      { surface: 'gateway', production: false },
    );
    expect(v).toEqual([]);
  });

  it('requires CSP and clickjacking defence on a web HTML document', () => {
    const missing = checkSecurityHeaders(
      { 'x-content-type-options': 'nosniff' },
      { surface: 'web', production: false, html: true },
    );
    expect(missing.map((x) => x.header)).toEqual(
      expect.arrayContaining([
        'X-Frame-Options/frame-ancestors',
        'Content-Security-Policy',
        'Referrer-Policy',
      ]),
    );
    const ok = checkSecurityHeaders(
      {
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
        'referrer-policy': 'strict-origin-when-cross-origin',
      },
      { surface: 'web', production: false, html: true },
    );
    expect(ok).toEqual([]);
  });

  it('requires HSTS only in production', () => {
    expect(
      checkSecurityHeaders(
        { 'x-content-type-options': 'nosniff' },
        { surface: 'gateway', production: true },
      ).map((x) => x.header),
    ).toContain('Strict-Transport-Security');
  });

  it('parses Set-Cookie flags', () => {
    const c = parseSetCookie('access_token=abc; Path=/; HttpOnly; Secure; SameSite=Strict');
    expect(c).toMatchObject({
      name: 'access_token',
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    });
  });

  it('flags a session cookie without HttpOnly and without Secure in production', () => {
    const v = checkCookieFlags(['access_token=abc; Path=/'], { production: true });
    const details = v.map((x) => x.detail).join('|');
    expect(details).toContain('HttpOnly');
    expect(details).toContain('Secure');
    expect(details).toContain('SameSite');
  });

  it('ignores non-session cookies', () => {
    expect(checkCookieFlags(['theme=dark; Path=/'], { production: true })).toEqual([]);
  });

  it('flags wildcard-with-credentials and reflected-origin CORS', () => {
    expect(
      checkCorsResponse(
        { 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' },
        'https://evil.test',
      ),
    ).toHaveLength(1);
    expect(
      checkCorsResponse(
        {
          'access-control-allow-origin': 'https://evil.test',
          'access-control-allow-credentials': 'true',
        },
        'https://evil.test',
      ),
    ).toHaveLength(1);
    expect(
      checkCorsResponse(
        { 'access-control-allow-origin': 'https://app.proctira.test' },
        'https://evil.test',
      ),
    ).toEqual([]);
  });
});
