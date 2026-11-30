import { describe, expect, it } from 'vitest';
import {
  isSafeRedirect,
  OPEN_REDIRECT_PAYLOADS,
  REDIRECT_PARAM_NAMES,
} from './redirect-payloads.js';

const ORIGIN = 'https://app.proctira.test';

describe('t09 open-redirect predicate', () => {
  it('treats same-origin and relative targets as safe', () => {
    expect(isSafeRedirect('', ORIGIN)).toBe(true);
    expect(isSafeRedirect('/dashboard', ORIGIN)).toBe(true);
    expect(isSafeRedirect('/students/1?tab=fees', ORIGIN)).toBe(true);
    expect(isSafeRedirect(`${ORIGIN}/home`, ORIGIN)).toBe(true);
  });

  it('rejects every open-redirect payload', () => {
    for (const p of OPEN_REDIRECT_PAYLOADS) {
      expect(isSafeRedirect(p, ORIGIN), p).toBe(false);
    }
  });

  it('rejects dangerous schemes and userinfo tricks', () => {
    expect(isSafeRedirect('javascript:alert(1)', ORIGIN)).toBe(false);
    expect(isSafeRedirect('data:text/html,x', ORIGIN)).toBe(false);
    expect(isSafeRedirect('https://trusted.test@evil.test', ORIGIN)).toBe(false);
    expect(isSafeRedirect('\\/\\/evil.test', ORIGIN)).toBe(false);
  });

  it('exposes the expected redirect parameter names', () => {
    for (const name of ['redirect', 'redirect_uri', 'returnTo', 'next']) {
      expect(REDIRECT_PARAM_NAMES).toContain(name);
    }
  });
});
