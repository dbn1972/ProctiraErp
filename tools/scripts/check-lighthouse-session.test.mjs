/**
 * PRC-M429 — the Lighthouse gate audits authenticated routes with a session.
 *
 * Loads apps/web/lighthouserc.cjs in a child process (it reads env at load)
 * and checks the wrapper's session helpers, the measured mobile floor, the
 * CI token minter and the ci.yml wiring.
 * Run with: node --test tools/scripts/check-lighthouse-session.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  SCORE_THRESHOLDS_MOBILE_3G,
  evaluateLhrAgainstThresholds,
  redirectedToLogin,
  sessionsToRun,
} from './check-lighthouse.mjs';
import { lhciAuthCookie, lhciSessionToken } from './lhci-session-cookie.mjs';

const RC = fileURLToPath(new URL('../../apps/web/lighthouserc.cjs', import.meta.url));

function loadRc(env) {
  const r = spawnSync(
    process.execPath,
    [
      '-e',
      `const c = require(${JSON.stringify(RC)});
       process.stdout.write(JSON.stringify({ urls: c.ci.collect.url, headers: c.ci.collect.settings.extraHeaders ?? null, outputDir: c.ci.upload.outputDir }));`,
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH, LHCI_QUIET: '1', ...env } },
  );
  return {
    status: r.status,
    stderr: r.stderr,
    config: r.status === 0 ? JSON.parse(r.stdout) : null,
  };
}

const COOKIE = JSON.stringify([{ name: 'access_token', value: 'aaa.bbb.ccc' }]);

test('anonymous session audits /login only and sends no cookie', () => {
  const { config } = loadRc({ LHCI_AUTH_COOKIE: COOKIE });
  assert.deepEqual(config.urls, ['http://localhost:3001/login']);
  assert.equal(config.headers, null);
  assert.match(config.outputDir, /\.lighthouseci\/desktop$/);
});

test('authenticated session audits the requiresAuth routes with the cookie header', () => {
  const { config } = loadRc({
    LHCI_SESSION: 'authenticated',
    LHCI_AUTH_COOKIE: COOKIE,
    LH_PROFILE: 'mobile-3g',
  });
  assert.deepEqual(config.urls, ['http://localhost:3001/', 'http://localhost:3001/attendance']);
  assert.deepEqual(config.headers, { Cookie: 'access_token=aaa.bbb.ccc' });
  assert.match(config.outputDir, /\.lighthouseci\/mobile-3g-auth$/);
});

test('authenticated session without a valid cookie fails closed', () => {
  for (const cookie of [
    undefined,
    'not json',
    '[]',
    JSON.stringify([{ name: 'a;b', value: 'x' }]),
  ]) {
    const env = { LHCI_SESSION: 'authenticated' };
    if (cookie !== undefined) env.LHCI_AUTH_COOKIE = cookie;
    const r = loadRc(env);
    assert.notEqual(r.status, 0, `accepted cookie ${cookie}`);
    assert.match(r.stderr, /LHCI_AUTH_COOKIE/);
  }
});

test('wrapper runs the authenticated session when a cookie is set; --require-auth refuses none', () => {
  assert.deepEqual(sessionsToRun({}), ['anonymous']);
  assert.deepEqual(sessionsToRun({ LHCI_AUTH_COOKIE: COOKIE }), ['anonymous', 'authenticated']);
  assert.throws(() => sessionsToRun({}, { requireAuth: true }), /LHCI_AUTH_COOKIE/);
});

test('a report redirected to /login is detected', () => {
  assert.equal(redirectedToLogin({ finalUrl: 'http://localhost:3001/login?returnTo=%2F' }), true);
  assert.equal(redirectedToLogin({ finalDisplayedUrl: 'http://localhost:3001/login/' }), true);
  assert.equal(redirectedToLogin({ finalUrl: 'http://localhost:3001/attendance' }), false);
});

test('mobile-3g performance is a hard floor (measured 0.46-0.6, floor 0.4)', () => {
  assert.equal(SCORE_THRESHOLDS_MOBILE_3G.performance, 0.4);
  const scores = { accessibility: 1, 'best-practices': 1, seo: 1 };
  const low = {
    categories: Object.fromEntries(
      Object.entries({ ...scores, performance: 0.35 }).map(([k, v]) => [k, { score: v }]),
    ),
  };
  const ok = {
    categories: Object.fromEntries(
      Object.entries({ ...scores, performance: 0.6 }).map(([k, v]) => [k, { score: v }]),
    ),
  };
  assert.equal(evaluateLhrAgainstThresholds(low, SCORE_THRESHOLDS_MOBILE_3G).passed, false);
  assert.equal(evaluateLhrAgainstThresholds(ok, SCORE_THRESHOLDS_MOBILE_3G).passed, true);
});

test('minted CI session carries the middleware claims and an unverifiable HS256 signature', () => {
  const now = 1_700_000_000;
  const [header, body, sig] = lhciSessionToken({ now }).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'HS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(claims.exp, now + 7200);
  assert.equal(claims.tenantId, '00000000-0000-4000-8000-000000000001');
  assert.equal(claims.roles[0].roleId, 'admin');
  assert.ok(sig.length > 20);
  // A fresh random key per token: two tokens with the same claims differ.
  assert.notEqual(lhciSessionToken({ now }).split('.')[2], sig);
  const cookie = JSON.parse(lhciAuthCookie({ now }));
  assert.equal(cookie[0].name, 'access_token');
});

test('ci.yml lighthouse job mints the session and requires the authenticated pass', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = ci.slice(ci.indexOf('\n  lighthouse:'), ci.indexOf('\n  integration-test:'));
  assert.match(
    job,
    /LHCI_AUTH_COOKIE=\$\(node tools\/scripts\/lhci-session-cookie\.mjs\)" >> "\$GITHUB_ENV"/,
  );
  assert.match(job, /check:lighthouse --strict --require-auth/);
  assert.doesNotMatch(job, /KEYCLOAK_|APP_ENV|DEPLOY_ENV/);
});
