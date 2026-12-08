/**
 * PR A Track 2 — UAT loopback TLS: compose overlay, tooling hooks and the
 * idempotent UAT CA / proxy certificate generator. UAT only.
 *
 *   node --test tools/scripts/uatenv/uatenv-tls.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { hostOptions } from './uatenv-render.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = join(ROOT, 'tools/scripts/uatenv');
const OVERLAY = 'infrastructure/uat-ec2/docker-compose.uatenv-tls.yml';
const GEN = join(HERE, 'uatenv-tls-secrets.sh');
const src = (f) => readFileSync(join(HERE, f), 'utf8');

test('TLS overlay publishes only 127.0.0.1:29043 -> 29443 and mounts the certificate read-only', () => {
  const text = readFileSync(join(ROOT, OVERLAY), 'utf8');
  const overlay = parse(text);
  assert.deepEqual(Object.keys(overlay.services), ['proxy']);
  const proxy = overlay.services.proxy;
  assert.deepEqual(proxy.ports, ['${UATENV_PROXY_BIND:-127.0.0.1}:29043:29443']);
  const m = /^\$\{UATENV_PROXY_BIND:-127\.0\.0\.1\}:(\d+):29443$/.exec(proxy.ports[0]);
  assert.ok(Number(m[1]) >= 29000 && Number(m[1]) <= 29099);
  const opts = hostOptions({ UATENV_UAT_TLS: '1' });
  assert.deepEqual(proxy.volumes, [
    `\${UATENV_RUNTIME_DIR:?Set UATENV_RUNTIME_DIR}/generated/tls/proxy.crt:${opts.uatTlsCert}:ro`,
    `\${UATENV_SECRETS_DIR:?Set UATENV_SECRETS_DIR}/tls/proxy.key:${opts.uatTlsKey}:ro`,
  ]);
  assert.match(proxy.user, /^\$\{UATENV_PROXY_TLS_USER:\?/);
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /0\.0\.0\.0|:latest/);
  // The production manifests never see the UAT CA or this overlay.
  for (const f of ['docker-compose.yml', 'docker-compose.prod.yml']) {
    if (!existsSync(join(ROOT, f))) continue;
    assert.doesNotMatch(readFileSync(join(ROOT, f), 'utf8'), /uat-tls|UATENV_UAT_TLS/);
  }
});

function composeArgs({ fileFlag, shellFlag } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tls-'));
  mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, 'secrets/uatenv.env'),
    fileFlag === undefined ? '' : `UATENV_UAT_TLS=${fileFlag}\n`,
    { mode: 0o600 },
  );
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
  chmodSync(join(bin, 'docker'), 0o755);
  const rel = join(home, 'runtime/releases/0123456789abcdef0123456789abcdef01234567');
  mkdirSync(rel, { recursive: true });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    UATENV_HOME: home,
    UATENV_RELEASE: rel,
    ...(shellFlag === undefined ? {} : { UATENV_UAT_TLS: shellFlag }),
  };
  return execFileSync(
    'bash',
    ['-c', `source "${join(HERE, 'uatenv-lib.sh')}" && uatenv_compose config -q`],
    { env, encoding: 'utf8' },
  );
}

test('uatenv_compose adds the TLS overlay only when UATENV_UAT_TLS=1', () => {
  assert.doesNotMatch(composeArgs(), /uatenv-tls\.yml/);
  assert.doesNotMatch(composeArgs({ fileFlag: '0' }), /uatenv-tls\.yml/);
  assert.match(composeArgs({ fileFlag: '1' }), /uatenv-tls\.yml/);
  assert.doesNotMatch(composeArgs({ fileFlag: '1', shellFlag: '0' }), /uatenv-tls\.yml/);
  assert.match(composeArgs({ shellFlag: '1' }), /uatenv-tls\.yml/);
});

test('UATENV_PORTS lists 29043 and the health check probes HTTPS with the UAT CA', () => {
  const ports = /UATENV_PORTS=\(([^)]*)\)/
    .exec(src('uatenv-lib.sh'))[1]
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
  assert.ok(ports.includes(29043));
  const health = src('uatenv-health.sh');
  assert.match(health, /if \[\[ "\$\{UATENV_UAT_TLS:-0\}" == "1" \]\]; then/);
  assert.match(health, /https:\/\/127\.0\.0\.1:29043\/__uatenv_proxy_health/);
  assert.match(health, /\[\[ "\$url" == https:\/\/\* \]\] && args\+=\(--cacert/);
});

// --- generator -------------------------------------------------------------

function run(home, args = [], extraEnv = {}) {
  const r = spawnSync('bash', [GEN, ...args], {
    env: { PATH: process.env.PATH, HOME: home, UATENV_HOME: home, ...extraEnv },
    encoding: 'utf8',
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const openssl = (...args) => execFileSync('openssl', args, { encoding: 'utf8' });
const mode = (p) => (statSync(p).mode & 0o777).toString(8);
const paths = (home) => ({
  caKey: join(home, 'secrets/tls/ca.key'),
  caCrt: join(home, 'runtime/generated/tls/ca.crt'),
  key: join(home, 'secrets/tls/proxy.key'),
  crt: join(home, 'runtime/generated/tls/proxy.crt'),
  env: join(home, 'secrets/uatenv.env'),
});
function assertNoKeyMaterial(out, home) {
  assert.doesNotMatch(out, /PRIVATE KEY|BEGIN /);
  const p = paths(home);
  for (const k of [p.key, p.caKey]) {
    const body = readFileSync(k, 'utf8')
      .split('\n')
      .filter((l) => l && !l.startsWith('-----'));
    for (const line of body) assert.ok(!out.includes(line), 'key material printed');
  }
}

test('generator creates the UAT CA and a proxy certificate that chains to it, modes 600/644', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  const r = run(home);
  assert.equal(r.code, 0, r.out);
  assertNoKeyMaterial(r.out, home);
  const p = paths(home);
  assert.equal(mode(p.caKey), '600');
  assert.equal(mode(p.key), '600');
  assert.equal(mode(p.caCrt), '644');
  assert.equal(mode(p.crt), '644');
  assert.equal(mode(join(home, 'secrets/tls')), '700');
  assert.equal(mode(p.env), '600');
  assert.match(openssl('verify', '-purpose', 'sslserver', '-CAfile', p.caCrt, p.crt), /: OK/);
  assert.match(
    openssl('x509', '-in', p.caCrt, '-noout', '-subject'),
    /proctira-uatenv internal CA/,
  );
  const ext = openssl('x509', '-in', p.crt, '-noout', '-ext', 'subjectAltName,extendedKeyUsage');
  for (const san of [
    'DNS:*.proctira.localhost',
    'DNS:*.proctira-uat.localhost',
    'DNS:localhost',
    'IP Address:127.0.0.1',
  ]) {
    assert.ok(ext.includes(san), san);
  }
  assert.match(ext, /TLS Web Server Authentication/);
  const env = readFileSync(p.env, 'utf8');
  assert.match(env, /^UATENV_UAT_TLS=1$/m);
  const st = statSync(p.key);
  assert.match(env, new RegExp(`^UATENV_PROXY_TLS_USER=${st.uid}:${st.gid}$`, 'm'));
  const check = run(home, ['--check']);
  assert.equal(check.code, 0, check.out);
  assertNoKeyMaterial(check.out, home);
});

test('generator is idempotent and keeps an operator UATENV_UAT_TLS=0', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  assert.equal(run(home).code, 0);
  const p = paths(home);
  const before = [p.caKey, p.caCrt, p.key, p.crt].map((f) => readFileSync(f, 'utf8'));
  writeFileSync(p.env, readFileSync(p.env, 'utf8').replace('UATENV_UAT_TLS=1', 'UATENV_UAT_TLS=0'));
  const again = run(home);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /nothing reissued/);
  assert.deepEqual(
    [p.caKey, p.caCrt, p.key, p.crt].map((f) => readFileSync(f, 'utf8')),
    before,
  );
  const env = readFileSync(p.env, 'utf8');
  assert.match(env, /^UATENV_UAT_TLS=0$/m);
  assert.equal((env.match(/^UATENV_PROXY_TLS_USER=/gm) ?? []).length, 1);
});

test('generator reissues an expiring, foreign or wrong-SAN certificate and --check refuses them', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  assert.equal(run(home).code, 0);
  const p = paths(home);
  const work = mkdtempSync(join(tmpdir(), 'uatenv-tlswork-'));
  // 1. A 1-day certificate from the same CA and key.
  openssl('req', '-new', '-key', p.key, '-subj', '/CN=short', '-out', join(work, 'csr'));
  writeFileSync(join(work, 'ext'), 'subjectAltName=DNS:localhost\n');
  openssl(
    ...['x509', '-req', '-in', join(work, 'csr'), '-CA', p.caCrt, '-CAkey', p.caKey],
    ...['-set_serial', '7', '-days', '1', '-extfile', join(work, 'ext'), '-out', p.crt],
  );
  assert.notEqual(run(home, ['--check']).code, 0);
  let r = run(home);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /issuing the proxy certificate \(proxy\.crt expires within 30 days\)/);
  assert.equal(run(home, ['--check']).code, 0);
  // 2. A self-signed certificate that does not chain to the UAT CA.
  openssl(
    ...['req', '-x509', '-key', p.key, '-subj', '/CN=foreign', '-days', '30'],
    ...['-out', p.crt],
  );
  assert.notEqual(run(home, ['--check']).code, 0);
  r = run(home);
  assert.match(r.out, /does not chain to the UAT CA/);
  assert.equal(run(home, ['--check']).code, 0);
  // 3. Different tenant base domain -> SANs differ -> reissued with the new names.
  r = run(home, [], { UATENV_TENANT_BASE_DOMAIN: 'uat.example.test' });
  assert.match(r.out, /SANs differ/);
  assert.match(
    openssl('x509', '-in', p.crt, '-noout', '-ext', 'subjectAltName'),
    /DNS:\*\.uat\.example\.test/,
  );
  // 4. A loose key mode is refused by --check.
  chmodSync(p.key, 0o644);
  const loose = run(home, ['--check'], { UATENV_TENANT_BASE_DOMAIN: 'uat.example.test' });
  assert.notEqual(loose.code, 0);
  assert.match(loose.out, /proxy\.key is mode 644, expected 600/);
  // The generator restores 600.
  assert.equal(run(home, [], { UATENV_TENANT_BASE_DOMAIN: 'uat.example.test' }).code, 0);
  assert.equal(mode(p.key), '600');
});

// SR-A6: the TLS overlay runs nginx as UATENV_PROXY_TLS_USER (the proxy.key
// owner). Under sudo that owner is 0:0 and the proxy would run as root. Tests
// cannot chown to root, so PATH shims report uid 0 for `id -u` / `stat %u:%g`.
function rootShims(home, { id = false, stat = false }) {
  const bin = join(home, 'shim-bin');
  mkdirSync(bin, { recursive: true });
  const realStat = execFileSync('bash', ['-c', 'command -v stat'], { encoding: 'utf8' }).trim();
  const realId = execFileSync('bash', ['-c', 'command -v id'], { encoding: 'utf8' }).trim();
  writeFileSync(
    join(bin, 'stat'),
    stat
      ? `#!/usr/bin/env bash\nif [[ "$1" == "-c" && "$2" == "%u:%g" ]]; then echo 0:0; exit 0; fi\nexec ${realStat} "$@"\n`
      : `#!/usr/bin/env bash\nexec ${realStat} "$@"\n`,
  );
  writeFileSync(
    join(bin, 'id'),
    id
      ? `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then echo 0; exit 0; fi\nexec ${realId} "$@"\n`
      : `#!/usr/bin/env bash\nexec ${realId} "$@"\n`,
  );
  chmodSync(join(bin, 'stat'), 0o755);
  chmodSync(join(bin, 'id'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

test('generator refuses to run as root and creates no key (SR-A6)', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  const r = run(home, [], rootShims(home, { id: true }));
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /refusing to run as root/);
  assert.equal(existsSync(paths(home).key), false);
});

test('generator refuses a root-owned proxy.key and never writes a uid-0 proxy user (SR-A6)', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  assert.equal(run(home).code, 0);
  const p = paths(home);
  const before = readFileSync(p.env, 'utf8');
  const r = run(home, [], rootShims(home, { stat: true }));
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /proxy\.key is owned by root/);
  assert.equal(readFileSync(p.env, 'utf8'), before);
  assert.doesNotMatch(readFileSync(p.env, 'utf8'), /^UATENV_PROXY_TLS_USER=0:/m);
});

test('--check refuses a uid-0 UATENV_PROXY_TLS_USER even when it matches the key owner (SR-A6)', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-tlsgen-'));
  assert.equal(run(home).code, 0);
  const p = paths(home);
  writeFileSync(
    p.env,
    readFileSync(p.env, 'utf8').replace(/^UATENV_PROXY_TLS_USER=.*$/m, 'UATENV_PROXY_TLS_USER=0:0'),
  );
  const r = run(home, ['--check'], rootShims(home, { stat: true }));
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /UATENV_PROXY_TLS_USER is uid 0/);
});

test('generator script follows the ops-script rules (no xtrace, no docker, no echoed key)', () => {
  const s = readFileSync(GEN, 'utf8');
  assert.doesNotMatch(s, /set -x|set -o xtrace/);
  assert.doesNotMatch(s, /^\s*docker\s/m);
  assert.doesNotMatch(s, /cat "\$(KEY|CA_KEY)"|-text/);
  execFileSync('bash', ['-n', GEN]);
});
