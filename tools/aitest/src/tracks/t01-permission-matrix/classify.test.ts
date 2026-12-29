import { describe, expect, it } from 'vitest';

import {
  apiVerdict,
  classifyApi,
  classifyRedirect,
  classifyWebPage,
  effectiveRead,
  webVerdict,
} from './classify.js';
import type { GatewayDecision } from './expected/gateway-model.js';

const allow: GatewayDecision = {
  verdict: 'allow',
  rule: 'registry',
  resource: 'student',
  action: 'read',
};
const deny: GatewayDecision = {
  verdict: 'deny',
  rule: 'registry',
  resource: 'fees',
  action: 'create',
};
const scim: GatewayDecision = { verdict: 'deny', rule: 'credential-only' };

describe('classifyApi', () => {
  it.each([
    [200, {}, 'passed'],
    [400, { code: 'VALIDATION_ERROR' }, 'passed'],
    [404, { code: 'NOT_FOUND' }, 'passed'],
    [422, {}, 'passed'],
    [500, {}, 'passed'],
    [401, { code: 'UNAUTHORIZED' }, 'unauthenticated'],
    [429, {}, 'rate-limited'],
    [0, undefined, 'unreachable'],
    [
      403,
      {
        code: 'FORBIDDEN',
        message: "No role assignment grants 'read' on 'fees' within the requested area scope",
      },
      'rbac-deny',
    ],
    [403, { code: 'FORBIDDEN', message: 'Platform administrator role required' }, 'rbac-deny'],
    [
      403,
      { code: 'FORBIDDEN', message: 'No RBAC resource is mapped for this path (default-deny)' },
      'rbac-deny',
    ],
    [
      403,
      {
        code: 'FORBIDDEN',
        message:
          'Mutating route has no inventory-declared resource/action guard (W1-SEC-02 fail-closed)',
      },
      'rbac-deny',
    ],
    [
      403,
      { code: 'FEATURE_NOT_ENTITLED', message: "Tenant is not entitled to feature 'x'" },
      'hook-deny',
    ],
    [403, { code: 'INSTITUTION_OUT_OF_SCOPE' }, 'hook-deny'],
    [403, { code: 'FORBIDDEN', message: 'Forbidden: role cannot list students' }, 'package-deny'],
    [403, { error: 'nope' }, 'package-deny'],
  ])('%i %j -> %s', (status, body, observed) => {
    expect(classifyApi(status, body).observed).toBe(observed);
  });
});

describe('apiVerdict truth table', () => {
  const o = (status: number, body: unknown) => classifyApi(status, body);
  const rbac = o(403, { code: 'FORBIDDEN', message: "No role assignment grants 'x'" });
  it('D36 platform privacy deny: passes only on 403 PLATFORM_PRIVACY_DENIED', () => {
    const d36 = { verdict: 'deny' as const, rule: 'platform-privacy-deny' };
    expect(apiVerdict(d36, o(403, { code: 'PLATFORM_PRIVACY_DENIED', message: 'x' })).passed).toBe(
      true,
    );
    expect(apiVerdict(d36, rbac).passed).toBe(false);
    expect(apiVerdict(d36, o(200, {})).passed).toBe(false);
    expect(apiVerdict(d36, o(401, { code: 'TENANT_REQUIRED' })).passed).toBe(false);
  });
  it('expected allow: passes unless the RBAC hook denies', () => {
    expect(apiVerdict(allow, o(200, {})).passed).toBe(true);
    expect(apiVerdict(allow, o(404, {})).passed).toBe(true);
    expect(
      apiVerdict(allow, o(403, { message: 'Forbidden: role cannot list students' })).passed,
    ).toBe(true);
    expect(apiVerdict(allow, rbac).passed).toBe(false);
  });
  it('expected deny: only an RBAC deny passes; anything that got through fails', () => {
    expect(apiVerdict(deny, rbac).passed).toBe(true);
    expect(apiVerdict(deny, o(400, {})).passed).toBe(false);
    expect(apiVerdict(deny, o(403, { message: 'package says no' })).passed).toBe(false);
  });
  it('earlier layers and transport problems are skips with a reason', () => {
    for (const r of [
      o(401, {}),
      o(429, {}),
      o(0, undefined),
      o(403, { code: 'FEATURE_NOT_ENTITLED' }),
    ]) {
      const v = apiVerdict(deny, r);
      expect(v.passed).toBe('skip');
      expect(v.reason).toBeTruthy();
    }
  });
  it('credential-only paths must refuse a JWT', () => {
    expect(apiVerdict(scim, o(401, { code: 'UNAUTHORIZED' })).passed).toBe(true);
    expect(apiVerdict(scim, o(200, {})).passed).toBe(false);
  });
});

describe('web classification', () => {
  it('redirect targets', () => {
    expect(classifyRedirect('/login?returnTo=%2Ffees')).toBe('login');
    expect(classifyRedirect('http://localhost:34020/parent')).toBe('portal-P');
    expect(classifyRedirect('/student')).toBe('portal-S');
    expect(classifyRedirect('/tenant-suspended')).toBe('suspended');
    expect(classifyRedirect('/institutions/x/overview')).toBe('redirect');
  });
  it('denied markers in HTML and in the streamed RSC payload, not in the i18n bundle', () => {
    expect(classifyWebPage(200, '<div data-testid="route-access-denied">')).toBe('denied');
    expect(classifyWebPage(200, '<h3 class="x">Access denied</h3>')).toBe('denied');
    expect(
      classifyWebPage(200, 'self.__next_f.push([1,"{\\"children\\":\\"Access denied\\"}"])'),
    ).toBe('denied');
    expect(classifyWebPage(200, '{\\"accessDeniedTitle\\":\\"Access denied\\"}')).toBe('open');
    expect(classifyWebPage(200, '<p>Access denied by the health service.</p>')).toBe('open');
  });
  it('errors and not-found', () => {
    expect(classifyWebPage(500, '')).toBe('error');
    expect(classifyWebPage(404, '')).toBe('not-found');
    expect(classifyWebPage(200, '<div data-testid="route-error-panel">')).toBe('error');
    expect(classifyWebPage(200, '<main data-testid="not-found-page">')).toBe('not-found');
    expect(classifyWebPage(200, '\\"data-testid\\":\\"not-found-page\\"')).toBe('open');
    expect(classifyWebPage(0, '')).toBe('unreachable');
  });
  it('webVerdict', () => {
    expect(webVerdict('denied', 'denied').passed).toBe(true);
    expect(webVerdict('denied', 'open').passed).toBe(false);
    expect(webVerdict('open', 'denied').passed).toBe(false);
    expect(webVerdict('open', 'error').passed).toBe('skip');
    expect(webVerdict('open-or-denied', 'denied').passed).toBe(true);
    expect(webVerdict('portal-P', 'portal-P').passed).toBe(true);
    expect(webVerdict('portal-P', 'open').passed).toBe(false);
    expect(webVerdict('public', 'login').passed).toBe(true);
    expect(webVerdict('redirect', 'denied').passed).toBe(true);
  });
  it('effectiveRead', () => {
    expect(effectiveRead(200, classifyApi(200, {}))).toBe('allow');
    expect(effectiveRead(403, classifyApi(403, { message: 'x' }))).toBe('deny');
    expect(effectiveRead(404, classifyApi(404, {}))).toBe('unknown');
  });
});
