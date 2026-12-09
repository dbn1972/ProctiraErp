/**
 * PR A T2.5 — header, cookie and TLS evaluation of uatenv-tls-check.mjs.
 * The header rules mirror tools/aitest/src/tracks/t09-security-probing/
 * header-policy.ts (read-only reference; not imported).
 *
 *   node --test tools/scripts/uatenv/uatenv-tls-check.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  EXTERNALLY_BLOCKED,
  FAIL,
  PASS,
  TARGETS,
  X5_REASON,
  cookieFlags,
  docsHidden,
  handshake,
  headerViolations,
  hstsMaxAge,
  isCertVerificationError,
  overall,
  parseArgs,
  renderMarkdown,
  sessionCookieViolations,
} from './uatenv-tls-check.mjs';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)));

const GOOD_WEB = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

test('parseArgs: targets, ports and required --out', () => {
  assert.deepEqual(TARGETS.uat, { httpsPort: 29043, httpPort: 29080 });
  const o = parseArgs(['--target', 'scratch', '--out', '/tmp/x']);
  assert.equal(o.httpsPort, 36443);
  assert.equal(o.httpPort, 36080);
  assert.equal(parseArgs(['--out', '/x', '--https-port', '1234']).httpsPort, 1234);
  assert.throws(() => parseArgs(['--target', 'prod', '--out', '/x']), /uat or scratch/);
  assert.throws(() => parseArgs(['--target', 'uat']), /--out/);
  assert.throws(() => parseArgs(['--out', '/x', '--https-port', '0']), /port/);
});

test('HSTS: missing, malformed and short max-age are violations in production', () => {
  assert.equal(hstsMaxAge('max-age=31536000; includeSubDomains'), 31536000);
  assert.equal(hstsMaxAge('includeSubDomains; max-age="600"'), 600);
  assert.equal(hstsMaxAge('max-age=abc'), null);
  assert.equal(hstsMaxAge(undefined), null);
  const { 'Strict-Transport-Security': _hsts, ...noHsts } = GOOD_WEB;
  assert.deepEqual(headerViolations(GOOD_WEB, { surface: 'web', html: true }), []);
  assert.match(headerViolations(noHsts, { surface: 'gateway' }).join(), /HSTS|Strict/);
  assert.match(
    headerViolations(
      { ...GOOD_WEB, 'Strict-Transport-Security': 'max-age=60' },
      { surface: 'gateway' },
    ).join(),
    /max-age 60/,
  );
});

test('nosniff and X-Powered-By apply to every surface (AIT-T09-001 / AIT-T09-002)', () => {
  const gw = { 'strict-transport-security': 'max-age=31536000' };
  assert.match(headerViolations(gw, { surface: 'gateway' }).join(), /nosniff/);
  assert.deepEqual(
    headerViolations({ ...gw, 'x-content-type-options': 'nosniff' }, { surface: 'gateway' }),
    [],
  );
  assert.match(
    headerViolations(
      { ...GOOD_WEB, 'X-Powered-By': 'Next.js' },
      { surface: 'web', html: true },
    ).join(),
    /X-Powered-By present \(Next\.js\)/,
  );
  // Node's IncomingHttpHeaders may carry arrays.
  assert.deepEqual(
    headerViolations({ ...gw, 'x-content-type-options': ['nosniff'] }, { surface: 'gateway' }),
    [],
  );
});

test('web HTML needs CSP frame-ancestors, X-Frame-Options and Referrer-Policy; JSON does not', () => {
  const bare = {
    'strict-transport-security': 'max-age=31536000',
    'x-content-type-options': 'nosniff',
  };
  const v = headerViolations(bare, { surface: 'web', html: true }).join('|');
  for (const want of [
    'Content-Security-Policy missing',
    'frame-ancestors',
    'X-Frame-Options',
    'Referrer-Policy',
  ]) {
    assert.ok(v.includes(want), want);
  }
  assert.deepEqual(headerViolations(bare, { surface: 'gateway' }), []);
});

test('session cookies need Secure, HttpOnly and SameSite; values never reach the flags', () => {
  const ok = [
    'access_token=SECRETVALUE; Path=/; HttpOnly; Secure; SameSite=lax',
    'refresh_token=OTHER; Path=/api/auth; HttpOnly; Secure; SameSite=strict',
  ];
  assert.deepEqual(sessionCookieViolations(ok), []);
  const flags = cookieFlags(ok[0]);
  assert.deepEqual(flags, { name: 'access_token', secure: true, httpOnly: true, sameSite: 'lax' });
  assert.doesNotMatch(JSON.stringify(flags), /SECRETVALUE/);
  const bad = sessionCookieViolations([
    'access_token=x; Path=/; HttpOnly; SameSite=lax',
    'refresh_token=y; Path=/; Secure; SameSite=None',
  ]);
  assert.deepEqual(bad, [
    'access_token without Secure',
    'refresh_token without HttpOnly',
    'refresh_token SameSite is "None"',
  ]);
  assert.deepEqual(sessionCookieViolations([]), ['access_token not set', 'refresh_token not set']);
});

test('only certificate-verification errors count as "refused without the UAT CA"', () => {
  for (const code of [
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  ]) {
    assert.ok(isCertVerificationError(code), code);
  }
  for (const code of ['ECONNREFUSED', 'timeout', 'ERR_TLS_CERT_ALTNAME_INVALID', undefined]) {
    assert.ok(!isCertVerificationError(code), String(code));
  }
});

test('docs hidden: anonymous refused and an authenticated user gets no OpenAPI document', () => {
  const r = (status, text = '') => ({ status, text });
  // The gateway auth hook answers 401 to anonymous requests for unregistered paths.
  assert.equal(docsHidden(r(401), r(404)).hidden, true);
  assert.equal(docsHidden(r(404), r(404)).hidden, true);
  assert.equal(docsHidden(r(403), r(403)).hidden, true);
  // Served to anyone, or to a signed-in user, is exposed.
  assert.equal(docsHidden(r(200, '{"openapi":"3.0.3"}'), r(200)).hidden, false);
  assert.equal(docsHidden(r(401), r(200, '{"openapi":"3.0.3"}')).hidden, false);
  assert.equal(docsHidden(r(401), r(200, '<html>Swagger UI</html>')).hidden, false);
  // A 401 for the signed-in user means the probe never reached the route.
  assert.equal(docsHidden(r(401), r(401)).hidden, false);
  assert.match(docsHidden(r(401), r(404)).detail, /anonymous HTTP 401; authenticated HTTP 404/);
});

test('report: overall, X5 always EXTERNALLY_BLOCKED', () => {
  const checks = [
    { id: 'a', status: PASS, detail: 'x' },
    { id: 'b', status: FAIL, detail: 'y|z' },
  ];
  assert.equal(overall(checks), FAIL);
  assert.equal(overall([checks[0]]), PASS);
  const md = renderMarkdown({
    target: 'scratch',
    label: 'pre-merge, scratch stack',
    checkedAt: 'now',
    httpsPort: 36443,
    httpPort: 36080,
    caSubject: 'CN=proctira-uatenv internal CA',
    overall: FAIL,
    checks,
    x5: { status: EXTERNALLY_BLOCKED, reason: X5_REASON },
  });
  assert.match(md, /\*\*Label: pre-merge, scratch stack\*\*/);
  assert.match(md, /\| X5 \| EXTERNALLY_BLOCKED \| .*security-group/);
  assert.match(md, /\| b \| FAIL \| y\\\|z \|/);
});

test('handshake verifies only with the UAT CA (certificate from uatenv-tls-secrets.sh)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlscheck-'));
  execFileSync('bash', [join(HERE, 'uatenv-tls-secrets.sh')], {
    env: { PATH: process.env.PATH, HOME: home, UATENV_HOME: home },
    stdio: 'ignore',
  });
  const ca = readFileSync(join(home, 'runtime/generated/tls/ca.crt'), 'utf8');
  const server = tls.createServer(
    {
      key: readFileSync(join(home, 'secrets/tls/proxy.key')),
      cert: readFileSync(join(home, 'runtime/generated/tls/proxy.crt')),
      minVersion: 'TLSv1.2',
    },
    (s) => s.end(),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const ok = await handshake(port, 'sunrise-public-school.proctira.localhost', ca);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.issuer, 'proctira-uatenv internal CA');
    assert.match(ok.protocol, /^TLSv1\.[23]$/);
    const api = await handshake(port, 'api.proctira-uat.localhost', ca);
    assert.equal(api.ok, true);
    const untrusted = await handshake(port, 'sunrise-public-school.proctira.localhost', undefined);
    assert.equal(untrusted.ok, false);
    assert.ok(isCertVerificationError(untrusted.error), untrusted.error);
    const wrongName = await handshake(port, 'example.com', ca);
    assert.equal(wrongName.ok, false);
  } finally {
    server.close();
  }
});
