#!/usr/bin/env node
/**
 * PR A T2.5 — rerunnable UAT TLS, security-header and session-cookie check
 * against the loopback HTTPS listener of the UAT proxy (UATENV_UAT_TLS=1).
 * UAT only.
 *
 *   node tools/scripts/uatenv/uatenv-tls-check.mjs --target uat|scratch --out <dir>
 *     [--label "<text>"] [--https-port N] [--http-port N]
 *
 * Every host name resolves to 127.0.0.1 (the proxy is loopback-only). Trust
 * comes from $UATENV_HOME/runtime/generated/tls/ca.crt (the UAT-internal CA)
 * only. Credentials come from $UATENV_HOME/secrets/uat-users.tsv, read
 * in-process and never printed. tls-results.{json,md} carry statuses,
 * header names/values and cookie attribute flags only: no token, cookie value
 * or password.
 *
 * Checks (each pass/fail):
 *   - TLS to the tenant, api and auth hosts verifies against the UAT CA with SNI,
 *     TLS 1.2+, issuer = the UAT CA; the same handshake fails without that CA.
 *   - HTTP stays: proxy health and the tenant /login on the HTTP listener.
 *   - Over HTTPS, production headers (rules mirror the t09 header policy,
 *     tools/aitest/src/tracks/t09-security-probing/header-policy.ts):
 *     web /login HSTS, nosniff, CSP with frame-ancestors, X-Frame-Options,
 *     Referrer-Policy, no X-Powered-By; gateway /health and an authenticated
 *     GET /api/v1/notifications/preferences nosniff, HSTS, no X-Powered-By;
 *     /docs and /docs/json hidden (anonymous 401/403/404 and signed-in 403/404,
 *     never an OpenAPI document).
 *   - Web sign-in over HTTPS as uat-parent (the browser flow: CSRF cookie from
 *     /login, double-submit header, same Origin) sets access/refresh cookies
 *     with Secure, HttpOnly and SameSite.
 *   - X5 (public exposure) is always EXTERNALLY_BLOCKED: no security-group or
 *     public DNS change is made by this work.
 */
import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { findUser, parseEnvFile, parseUsersTsv, request } from './uatenv-x-providers.mjs';

export const PASS = 'PASS';
export const FAIL = 'FAIL';
export const EXTERNALLY_BLOCKED = 'EXTERNALLY_BLOCKED';
export const HSTS_MIN_MAX_AGE = 31536000;
export const SESSION_COOKIES = ['access_token', 'refresh_token'];

export const TARGETS = {
  uat: { httpsPort: 29043, httpPort: 29080 },
  scratch: { httpsPort: 36443, httpPort: 36080 },
};

export const X5_REASON =
  'Public exposure needs an AWS security-group rule, public DNS names and a publicly trusted ' +
  'certificate; this work makes no security-group or DNS change (owner decision 2026-11-30). ' +
  'Owner steps: docs/testing/uat/UAT_PROVIDER_EMULATORS_AND_TLS.md, "X5 public exposure".';

// ─── pure helpers (unit-tested) ──────────────────────────────────────────────

export function parseArgs(argv) {
  const opts = { target: 'uat', out: '', label: '' };
  const ports = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined) throw new Error(`bad argument ${flag}`);
    const name = flag.slice(2);
    if (name === 'target') {
      if (!TARGETS[value]) throw new Error('--target must be uat or scratch');
      opts.target = value;
    } else if (name === 'out') opts.out = value;
    else if (name === 'label') opts.label = value;
    else if (name === 'https-port' || name === 'http-port') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`--${name} must be a port`);
      ports[name === 'https-port' ? 'httpsPort' : 'httpPort'] = n;
    } else throw new Error(`unknown flag --${name}`);
  }
  if (!opts.out) throw new Error('--out <dir> is required');
  return { ...opts, ...TARGETS[opts.target], ...ports };
}

function lower(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/** HSTS max-age in seconds, or null when the header is missing or malformed. */
export function hstsMaxAge(value) {
  const m = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?\s*(?:;|$)/i.exec(String(value ?? ''));
  return m ? Number(m[1]) : null;
}

/**
 * Production header violations for one response. Same rules as the t09 policy
 * (nosniff everywhere, no X-Powered-By, CSP + frame protection + Referrer-Policy
 * on web HTML, HSTS in production), plus a one-year HSTS floor.
 */
export function headerViolations(rawHeaders, { surface, html = false }) {
  const h = lower(rawHeaders);
  const v = [];
  if ((h['x-content-type-options'] ?? '').toLowerCase() !== 'nosniff') {
    v.push('X-Content-Type-Options is not nosniff');
  }
  if (h['x-powered-by']) v.push(`X-Powered-By present (${h['x-powered-by']})`);
  const maxAge = hstsMaxAge(h['strict-transport-security']);
  if (maxAge === null) v.push('Strict-Transport-Security missing');
  else if (maxAge < HSTS_MIN_MAX_AGE) v.push(`Strict-Transport-Security max-age ${maxAge} < 1y`);
  if (surface === 'web' && html) {
    const csp = h['content-security-policy'] ?? '';
    const xfo = (h['x-frame-options'] ?? '').toLowerCase();
    if (!csp) v.push('Content-Security-Policy missing');
    if (!/frame-ancestors\s+/i.test(csp)) v.push('CSP has no frame-ancestors');
    if (xfo !== 'deny' && xfo !== 'sameorigin') v.push('X-Frame-Options not DENY/SAMEORIGIN');
    if (!h['referrer-policy']) v.push('Referrer-Policy missing');
  }
  return v;
}

/** Flags of one Set-Cookie line (never its value). */
export function cookieFlags(line) {
  const [pair = '', ...attrs] = String(line)
    .split(';')
    .map((s) => s.trim());
  const lowerAttrs = attrs.map((a) => a.toLowerCase());
  const sameSite = attrs.find((a) => a.toLowerCase().startsWith('samesite='));
  return {
    name: pair.split('=')[0] ?? '',
    secure: lowerAttrs.includes('secure'),
    httpOnly: lowerAttrs.includes('httponly'),
    sameSite: sameSite ? sameSite.split('=')[1] : '',
  };
}

/** Violations for the session cookies; every name in `required` must be set. */
export function sessionCookieViolations(setCookies, required = SESSION_COOKIES) {
  const flags = [setCookies ?? []].flat().map(cookieFlags);
  const v = [];
  for (const name of required) {
    const c = flags.find((f) => f.name === name);
    if (!c) {
      v.push(`${name} not set`);
      continue;
    }
    if (!c.secure) v.push(`${name} without Secure`);
    if (!c.httpOnly) v.push(`${name} without HttpOnly`);
    if (!/^(lax|strict)$/i.test(c.sameSite)) v.push(`${name} SameSite is "${c.sameSite}"`);
  }
  return v;
}

const OPENAPI_BODY = /"openapi"\s*:|"swagger"\s*:|swagger-ui/i;

/**
 * Whether the OpenAPI docs are hidden in production (G-713: not registered
 * unless DOCS_PUBLIC=1). Anonymous requests may be answered 401 by the gateway
 * auth hook before routing, so a signed-in request must also find nothing
 * (404/403) and no response may carry an OpenAPI document or the Swagger UI.
 */
export function docsHidden(anonymous, authenticated) {
  const served = [anonymous, authenticated].some(
    (r) => r.status >= 200 && r.status < 300 && OPENAPI_BODY.test(r.text ?? ''),
  );
  const hidden =
    !served &&
    [401, 403, 404].includes(anonymous.status) &&
    [403, 404].includes(authenticated.status);
  return {
    hidden,
    detail: `anonymous HTTP ${anonymous.status}; authenticated HTTP ${authenticated.status}${served ? '; OpenAPI document served' : ''}`,
  };
}

/** Node/OpenSSL error codes for an untrusted or mismatched certificate. */
export function isCertVerificationError(code) {
  return /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)?|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_UNTRUSTED)$/.test(
    String(code ?? ''),
  );
}

export function overall(checks) {
  return checks.every((c) => c.status === PASS) ? PASS : FAIL;
}

export function renderMarkdown(result) {
  const lines = [
    `# UAT TLS check (${result.target})`,
    '',
    result.label ? `**Label: ${result.label}**` : '',
    '',
    `- Checked at ${result.checkedAt}; HTTPS port ${result.httpsPort}, HTTP port ${result.httpPort}.`,
    `- Trust anchor: the UAT-internal CA (${result.caSubject}); loopback only.`,
    `- Overall: **${result.overall}** (${result.checks.filter((c) => c.status === PASS).length}/${result.checks.length} checks pass).`,
    '',
    '| Check | Result | Detail |',
    '|---|---|---|',
    ...result.checks.map(
      (c) => `| ${c.id} | ${c.status} | ${String(c.detail).replace(/\|/g, '\\|')} |`,
    ),
    '',
    '| Item | Result | Reason |',
    '|---|---|---|',
    `| X5 | ${result.x5.status} | ${result.x5.reason} |`,
    '',
  ];
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}

// ─── network ─────────────────────────────────────────────────────────────────

/** TLS handshake to 127.0.0.1:<port> with SNI <servername>. */
export function handshake(port, servername, ca) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      servername,
      ...(ca ? { ca } : {}),
      rejectUnauthorized: true,
      timeout: 15_000,
    });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      resolve({
        ok: socket.authorized,
        protocol: socket.getProtocol(),
        issuer: cert?.issuer?.CN ?? '',
        subjectaltname: cert?.subjectaltname ?? '',
        validTo: cert?.valid_to ?? '',
      });
      socket.end();
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    socket.once('error', (err) => resolve({ ok: false, error: err.code || err.message }));
  });
}

function loadContext(opts) {
  const home =
    process.env.UATENV_HOME ||
    join(homedir(), 'ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2');
  const env = parseEnvFile(readFileSync(join(home, 'secrets/uatenv.env'), 'utf8'));
  const ca = readFileSync(join(home, 'runtime/generated/tls/ca.crt'), 'utf8');
  const users = parseUsersTsv(readFileSync(join(home, 'secrets/uat-users.tsv'), 'utf8'));
  const tenantBase = env.UATENV_TENANT_BASE_DOMAIN || 'proctira.localhost';
  const platform = env.UATENV_PLATFORM_DOMAIN || 'proctira-uat.localhost';
  const parent = findUser(users, 'uat-parent');
  const tenantSlug = parent.tenant_slug || 'sunrise-public-school';
  return {
    ...opts,
    ca,
    caSubject: new X509Certificate(ca).subject.replace(/\n/g, ', '),
    caCn: /CN=([^\n,]+)/.exec(new X509Certificate(ca).subject)?.[1] ?? '',
    parent,
    hosts: {
      tenant: `${tenantSlug}.${tenantBase}`,
      api: `api.${platform}`,
      auth: `auth.${platform}`,
    },
  };
}

const https = (ctx, host, path) => `https://${host}:${ctx.httpsPort}${path}`;
const http = (ctx, host, path) => `http://${host}:${ctx.httpPort}${path}`;

async function safe(id, fn) {
  try {
    return await fn();
  } catch (err) {
    return { id, status: FAIL, detail: `error: ${err instanceof Error ? err.message : err}` };
  }
}

function headerCheck(id, res, opts, expect = /^2\d\d$/) {
  const v = headerViolations(res.headers, opts);
  const okStatus = expect.test(String(res.status));
  const h = lower(res.headers);
  const seen = [
    `HTTP ${res.status}`,
    `HSTS="${h['strict-transport-security'] ?? ''}"`,
    `nosniff=${(h['x-content-type-options'] ?? '') === 'nosniff'}`,
    `X-Powered-By=${h['x-powered-by'] ? 'present' : 'absent'}`,
  ];
  if (opts.surface === 'web') {
    seen.push(
      `XFO=${h['x-frame-options'] ?? ''}`,
      `frame-ancestors=${/frame-ancestors\s+/i.test(h['content-security-policy'] ?? '')}`,
      `Referrer-Policy=${h['referrer-policy'] ?? ''}`,
    );
  }
  return {
    id,
    status: okStatus && v.length === 0 ? PASS : FAIL,
    detail: [...seen, ...v.map((x) => `VIOLATION ${x}`)].join('; '),
  };
}

export async function runChecks(ctx) {
  const checks = [];
  for (const [name, host] of Object.entries(ctx.hosts)) {
    checks.push(
      await safe(`tls:uat-ca:${name}`, async () => {
        const r = await handshake(ctx.httpsPort, host, ctx.ca);
        const ok = r.ok && /^TLSv1\.[23]$/.test(r.protocol ?? '') && r.issuer === ctx.caCn;
        return {
          id: `tls:uat-ca:${name}`,
          status: ok ? PASS : FAIL,
          detail: r.ok
            ? `${host}: verified, ${r.protocol}, issuer CN=${r.issuer}, ${r.subjectaltname}, notAfter ${r.validTo}`
            : `${host}: ${r.error}`,
        };
      }),
    );
  }
  checks.push(
    await safe('tls:refused-without-uat-ca', async () => {
      const r = await handshake(ctx.httpsPort, ctx.hosts.tenant, undefined);
      return {
        id: 'tls:refused-without-uat-ca',
        // A certificate-verification error, not a connection failure.
        status: !r.ok && isCertVerificationError(r.error) ? PASS : FAIL,
        detail: r.ok
          ? 'handshake verified with the default trust store (UAT CA must be the only trust)'
          : `refused: ${r.error}`,
      };
    }),
  );
  checks.push(
    await safe('http:proxy-health', async () => {
      const res = await request(http(ctx, '127.0.0.1', '/__uatenv_proxy_health'));
      return {
        id: 'http:proxy-health',
        status: res.status === 200 ? PASS : FAIL,
        detail: `HTTP ${res.status}`,
      };
    }),
  );
  checks.push(
    await safe('http:web-login-still-served', async () => {
      const res = await request(http(ctx, ctx.hosts.tenant, '/login'));
      return {
        id: 'http:web-login-still-served',
        status: res.status === 200 ? PASS : FAIL,
        detail: `HTTP ${res.status} on the HTTP listener`,
      };
    }),
  );
  checks.push(
    await safe('https:proxy-health', async () => {
      const res = await request(https(ctx, '127.0.0.1', '/__uatenv_proxy_health'), { ca: ctx.ca });
      return {
        id: 'https:proxy-health',
        status: res.status === 200 ? PASS : FAIL,
        detail: `HTTP ${res.status}`,
      };
    }),
  );
  checks.push(
    await safe('https:web-login-headers', async () =>
      headerCheck(
        'https:web-login-headers',
        await request(https(ctx, ctx.hosts.tenant, '/login'), { ca: ctx.ca }),
        { surface: 'web', html: true },
      ),
    ),
  );
  checks.push(
    await safe('https:gateway-health-headers', async () =>
      headerCheck(
        'https:gateway-health-headers',
        await request(https(ctx, ctx.hosts.api, '/health'), { ca: ctx.ca }),
        { surface: 'gateway' },
      ),
    ),
  );
  // Gateway password grant over HTTPS as uat-parent (token kept in memory only).
  let bearer = null;
  let loginStatus = 0;
  try {
    const login = await request(https(ctx, ctx.hosts.api, '/api/v1/auth/password'), {
      method: 'POST',
      ca: ctx.ca,
      body: { username: ctx.parent.username, password: ctx.parent.password },
    });
    loginStatus = login.status;
    if (login.status === 200 && login.json?.accessToken) {
      bearer = { authorization: `Bearer ${login.json.accessToken}` };
    }
  } catch (err) {
    loginStatus = `error: ${err instanceof Error ? err.message : err}`;
  }
  const noLogin = (id) => ({
    id,
    status: FAIL,
    detail: `gateway password login over HTTPS: HTTP ${loginStatus}`,
  });
  checks.push(
    await safe('https:gateway-authenticated-headers', async () => {
      if (!bearer) return noLogin('https:gateway-authenticated-headers');
      const res = await request(https(ctx, ctx.hosts.api, '/api/v1/notifications/preferences'), {
        ca: ctx.ca,
        headers: bearer,
      });
      const c = headerCheck('https:gateway-authenticated-headers', res, { surface: 'gateway' });
      return { ...c, detail: `GET /api/v1/notifications/preferences as uat-parent: ${c.detail}` };
    }),
  );
  for (const path of ['/docs', '/docs/json']) {
    const id = `https:docs-hidden:${path}`;
    checks.push(
      await safe(id, async () => {
        if (!bearer) return noLogin(id);
        const anonymous = await request(https(ctx, ctx.hosts.api, path), { ca: ctx.ca });
        const authenticated = await request(https(ctx, ctx.hosts.api, path), {
          ca: ctx.ca,
          headers: bearer,
        });
        const d = docsHidden(anonymous, authenticated);
        return { id, status: d.hidden ? PASS : FAIL, detail: d.detail };
      }),
    );
  }
  checks.push(
    await safe('https:web-session-cookies', async () => {
      const origin = `https://${ctx.hosts.tenant}:${ctx.httpsPort}`;
      const page = await request(`${origin}/login`, { ca: ctx.ca });
      const pageCookies = [page.headers['set-cookie'] ?? []].flat();
      const csrfLine = pageCookies.find((l) => l.startsWith('csrf_token='));
      if (!csrfLine) {
        return {
          id: 'https:web-session-cookies',
          status: FAIL,
          detail: `GET /login HTTP ${page.status}: no csrf_token cookie`,
        };
      }
      const csrf = csrfLine.split(';')[0].slice('csrf_token='.length);
      const res = await request(`${origin}/api/auth/login`, {
        method: 'POST',
        ca: ctx.ca,
        headers: { origin, cookie: `csrf_token=${csrf}`, 'x-csrf-token': csrf },
        body: { email: ctx.parent.username, password: ctx.parent.password },
      });
      const set = [res.headers['set-cookie'] ?? []].flat();
      const v = sessionCookieViolations(set);
      const csrfFlags = cookieFlags(csrfLine);
      if (!csrfFlags.secure) v.push('csrf_token without Secure');
      const described = set
        .map(cookieFlags)
        .filter((f) => SESSION_COOKIES.includes(f.name))
        .map(
          (f) =>
            `${f.name}(Secure=${f.secure}, HttpOnly=${f.httpOnly}, SameSite=${f.sameSite || '-'})`,
        );
      return {
        id: 'https:web-session-cookies',
        status: res.status === 200 && v.length === 0 ? PASS : FAIL,
        detail: [
          `POST /api/auth/login as uat-parent HTTP ${res.status}`,
          ...described,
          `csrf_token(Secure=${csrfFlags.secure}, SameSite=${csrfFlags.sameSite || '-'})`,
          ...v.map((x) => `VIOLATION ${x}`),
        ].join('; '),
      };
    }),
  );
  return checks;
}

export async function main(argv) {
  const opts = parseArgs(argv);
  const ctx = loadContext(opts);
  if (process.env.NODE_EXTRA_CA_CERTS) {
    throw new Error(
      'unset NODE_EXTRA_CA_CERTS: the "refused without the UAT CA" check needs the default trust store',
    );
  }
  const checks = await runChecks(ctx);
  const result = {
    target: ctx.target,
    label: ctx.label,
    checkedAt: new Date().toISOString(),
    httpsPort: ctx.httpsPort,
    httpPort: ctx.httpPort,
    caSubject: ctx.caSubject,
    hosts: ctx.hosts,
    overall: overall(checks),
    checks,
    x5: { item: 'X5', status: EXTERNALLY_BLOCKED, reason: X5_REASON },
  };
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, 'tls-results.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(opts.out, 'tls-results.md'), renderMarkdown(result));
  for (const c of checks) console.log(`${c.status.padEnd(4)} ${c.id}`);
  console.log(`X5   ${EXTERNALLY_BLOCKED}`);
  console.log(`overall ${result.overall}; results in ${opts.out}/tls-results.{json,md}`);
  return result.overall === PASS ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`uatenv-tls-check: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    },
  );
}
