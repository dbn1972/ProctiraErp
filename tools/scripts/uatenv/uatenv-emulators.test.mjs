/**
 * PR A Track 1 — UAT provider emulator overlay, tooling hooks and Keycloak SMTP.
 * UAT only: nothing here may reach the production manifests.
 *
 *   node --test tools/scripts/uatenv/uatenv-emulators.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { hostOptions, renderRealm } from './uatenv-render.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = join(ROOT, 'tools/scripts/uatenv');
const OVERLAY = 'infrastructure/uat-ec2/docker-compose.uatenv-emulators.yml';
const overlayText = readFileSync(join(ROOT, OVERLAY), 'utf8');
// Compose supports YAML merge keys (`<<: *uatenv-emulator`); the yaml package needs `merge`.
const overlay = parse(overlayText.replace(/ !(override|reset)\b/g, ''), { merge: true });
const EMULATORS = ['razorpay-emulator', 'msg91-emulator', 'ses-emulator', 'fcm-emulator'];
const SIDECARS = [...EMULATORS, 'mailpit'];

/** LIVE_ADAPTER_ENV names parsed from the providers package (single source of truth). */
function liveAdapterEnvNames() {
  const text = readFileSync(join(ROOT, 'packages/backend/providers/src/index.ts'), 'utf8');
  const block = text.slice(text.indexOf('export const LIVE_ADAPTER_ENV'));
  const body = block.slice(0, block.indexOf('};'));
  return [...body.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);
}

test('emulator and mailpit ports are loopback-bound inside 29050-29054', () => {
  const seen = [];
  for (const name of SIDECARS) {
    const svc = overlay.services[name];
    assert.ok(svc, `${name} missing`);
    assert.equal(svc.ports.length, 1, `${name} publishes exactly one port`);
    const m = /^\$\{UATENV_BIND:-127\.0\.0\.1\}:(\d+):\d+$/.exec(String(svc.ports[0]));
    assert.ok(m, `${name} port ${svc.ports[0]} must be \${UATENV_BIND:-127.0.0.1}:<290xx>:<port>`);
    const host = Number(m[1]);
    assert.ok(host >= 29050 && host <= 29054, `${name} host port ${host}`);
    seen.push(host);
  }
  assert.deepEqual(seen.sort(), [29050, 29051, 29052, 29053, 29054]);
  // SMTP is never published.
  assert.doesNotMatch(overlayText, /:1025['"]?\s*$/m);
});

test('no 0.0.0.0 publish, no :latest; images only through digest-pinned env vars', () => {
  // SEC-O4: the only 0.0.0.0 is each emulator's in-container HOST (compose network);
  // published ports stay on loopback (test above).
  const code = overlayText.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(code.replace(/^\s*HOST: '0\.0\.0\.0'\s*$/gm, ''), /0\.0\.0\.0/);
  for (const name of EMULATORS) {
    assert.equal(overlay.services[name].environment.HOST, '0.0.0.0', `${name} HOST`);
  }
  assert.doesNotMatch(overlayText, /:latest\b/);
  for (const name of SIDECARS) {
    assert.match(
      overlay.services[name].image,
      /^\$\{UATENV_(EMULATOR|MAILPIT)_IMAGE:\?/,
      `${name} image must come from a digest-pinned env var`,
    );
  }
  const generator = readFileSync(join(HERE, 'uatenv-emulator-secrets.sh'), 'utf8');
  assert.match(generator, /node:20-alpine@sha256:[0-9a-f]{64}/);
  assert.match(generator, /axllent\/mailpit:[\w.-]+@sha256:[0-9a-f]{64}/);
});

test('every sidecar has limits, json-file logging, read-only root and a healthcheck', () => {
  for (const name of SIDECARS) {
    const svc = overlay.services[name];
    assert.ok(svc.deploy?.resources?.limits?.cpus && svc.deploy.resources.limits.memory, name);
    assert.equal(svc.logging?.driver, 'json-file', name);
    assert.ok(svc.logging?.options?.['max-size'], name);
    assert.equal(svc.read_only, true, `${name} read_only`);
    assert.ok(svc.healthcheck?.test, `${name} healthcheck`);
    assert.notEqual(svc.user, undefined, `${name} runs as a non-root user`);
    assert.notEqual(svc.user, 'root', name);
  }
});

test('emulator code is mounted read-only from the installed tooling', () => {
  for (const name of EMULATORS) {
    const svc = overlay.services[name];
    assert.deepEqual(svc.command, ['node', '/emulators/provider-emulator.mjs']);
    assert.deepEqual(svc.volumes, [
      '${UATENV_RUNTIME_DIR:?Set UATENV_RUNTIME_DIR}/tooling/infrastructure/uat-ec2/emulators:/emulators:ro',
    ]);
    assert.ok(svc.environment.EMULATOR_CAPTURE_TOKEN, `${name} capture token`);
  }
});

test('gateway env carries every LIVE_ADAPTER_ENV name, the overrides and the flag', () => {
  const env = overlay.services['api-gateway'].environment;
  const names = liveAdapterEnvNames();
  assert.ok(names.length >= 12, `parsed ${names.length} LIVE_ADAPTER_ENV names`);
  for (const name of [
    ...names,
    'PROVIDER_MODE_FEES',
    'PROVIDER_MODE_NOTIFICATION',
    'ALLOW_PROVIDER_EMULATORS',
    'RAZORPAY_API_BASE_URL',
    'MSG91_API_BASE_URL',
    'SES_API_BASE_URL',
    'FCM_API_BASE_URL',
    'FCM_TOKEN_URL',
  ]) {
    assert.match(String(env[name]), new RegExp(`^\\$\\{${name}:\\?`), `gateway env ${name}`);
  }
  // Global PROVIDER_MODE is not switched: WhatsApp/communication stay sandbox.
  assert.equal(env.PROVIDER_MODE, undefined);
});

test('no emulator override or allow flag reaches the production manifests', () => {
  const forbidden =
    /ALLOW_PROVIDER_EMULATORS|RAZORPAY_API_BASE_URL|MSG91_API_BASE_URL|SES_API_BASE_URL|FCM_API_BASE_URL|FCM_TOKEN_URL/;
  const walk = (dir) =>
    readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
  const files = [
    join(ROOT, 'docker-compose.yml'),
    ...walk(join(ROOT, 'infrastructure/helm')),
    ...walk(join(ROOT, 'infrastructure/k8s')),
  ];
  for (const file of files) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      forbidden,
      `${file} must not carry emulator settings`,
    );
  }
});

/** Run uatenv_compose with a fake docker that prints its arguments. */
function composeArgs({ fileFlag, shellFlag } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-emu-'));
  mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, 'secrets/uatenv.env'),
    fileFlag === undefined ? '' : `UATENV_EMULATORS=${fileFlag}\n`,
    {
      mode: 0o600,
    },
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
    ...(shellFlag === undefined ? {} : { UATENV_EMULATORS: shellFlag }),
  };
  return execFileSync(
    'bash',
    ['-c', `source "${join(HERE, 'uatenv-lib.sh')}" && uatenv_compose config -q`],
    { env, encoding: 'utf8' },
  );
}

test('uatenv_compose adds the emulator overlay only when UATENV_EMULATORS=1', () => {
  assert.doesNotMatch(composeArgs(), /uatenv-emulators\.yml/);
  assert.doesNotMatch(composeArgs({ fileFlag: '0' }), /uatenv-emulators\.yml/);
  assert.match(composeArgs({ fileFlag: '1' }), /uatenv-emulators\.yml/);
  // The shell wins over the file (same rule as UATENV_PUBLIC_TLS).
  assert.doesNotMatch(composeArgs({ fileFlag: '1', shellFlag: '0' }), /uatenv-emulators\.yml/);
  assert.match(composeArgs({ shellFlag: '1' }), /uatenv-emulators\.yml/);
});

test('UATENV_PORTS lists the emulator capture ports', () => {
  const lib = readFileSync(join(HERE, 'uatenv-lib.sh'), 'utf8');
  const ports = /UATENV_PORTS=\(([^)]*)\)/.exec(lib)[1].split(/\s+/).filter(Boolean).map(Number);
  for (const p of [29050, 29051, 29052, 29053, 29054]) assert.ok(ports.includes(p), `port ${p}`);
});

test('SR-A5: the realm renders SMTP and reset password only with the emulators on', () => {
  const realm = JSON.parse(readFileSync(join(ROOT, 'infra/keycloak/proctira-realm.json'), 'utf8'));
  const secret = 'b'.repeat(64);
  const smtpEnv = {
    UATENV_SMTP_HOST: 'mailpit',
    UATENV_SMTP_PORT: '1025',
    UATENV_SMTP_FROM: 'no-reply@proctira-uat.test',
  };
  // No SMTP sink: an explicit empty smtpServer (the realm PUT clears a stale Mailpit
  // host) and no "Forgot password" link that cannot deliver.
  for (const env of [{}, smtpEnv, { ...smtpEnv, UATENV_EMULATORS: '0' }]) {
    const out = renderRealm(realm, hostOptions(env), secret);
    assert.deepEqual(out.smtpServer, {}, JSON.stringify(env));
    assert.equal(out.resetPasswordAllowed, false, JSON.stringify(env));
  }
  const withSmtp = renderRealm(realm, hostOptions({ ...smtpEnv, UATENV_EMULATORS: '1' }), secret);
  assert.equal(withSmtp.resetPasswordAllowed, true);
  assert.deepEqual(withSmtp.smtpServer, {
    host: 'mailpit',
    port: '1025',
    from: 'no-reply@proctira-uat.test',
    fromDisplayName: 'Proctira UAT',
    ssl: 'false',
    starttls: 'false',
    auth: 'false',
  });
  const keycloak = readFileSync(join(HERE, 'uatenv-keycloak.sh'), 'utf8');
  assert.match(keycloak, /"resetPasswordAllowed", "smtpServer"/);
});

test('SEC-O2: UAT secrets under .agents/ are git-ignored', () => {
  for (const path of [
    '.agents/tasks/ProctiraErp-uat-environment-ec2/secrets/uatenv.env',
    '.agents/tasks/ProctiraErp-uat-environment-ec2/secrets/tls/proxy.key',
    '.agents/tasks/some-task/scratch/uatenv-home/secrets/uat-users.tsv',
  ]) {
    // Exit 0 = ignored; --no-index so tracked state does not matter.
    execFileSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: ROOT });
  }
  // Task notes under .agents/ stay committable.
  assert.throws(() =>
    execFileSync('git', ['check-ignore', '-q', '--no-index', '.agents/tasks/x/notes.md'], {
      cwd: ROOT,
    }),
  );
});

// ─── T1.11 generator ─────────────────────────────────────────────────────────

const GENERATOR = join(HERE, 'uatenv-emulator-secrets.sh');

function readEnv(file) {
  const out = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

test('generator is idempotent, mode 600, writes every managed name and prints no value', async () => {
  const { createHash, createSign, createVerify } = await import('node:crypto');
  const { spawnSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'uatenv-emu-gen-'));
  const env = { PATH: process.env.PATH, HOME: home, UATENV_HOME: home, UATENV_GUARD_CMD: 'true' };
  const first = spawnSync('bash', [GENERATOR], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const file = join(home, 'secrets/uatenv.env');
  const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  const before = hash();
  const second = spawnSync('bash', [GENERATOR], { env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(hash(), before, 'second run must not change uatenv.env');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const names = spawnSync('bash', [GENERATOR, '--names'], { env, encoding: 'utf8' })
    .stdout.trim()
    .split('\n');
  const values = readEnv(file);
  for (const name of names) assert.ok(values[name], `missing ${name}`);
  for (const name of [
    'UATENV_EMULATORS',
    'EMULATOR_CAPTURE_TOKEN',
    'RAZORPAY_KEY_ID',
    'FCM_PRIVATE_KEY',
    'FCM_EMULATOR_PUBLIC_KEY',
    'UATENV_SMTP_HOST',
  ]) {
    assert.ok(names.includes(name), `--names lists ${name}`);
  }
  assert.equal(values.UATENV_EMULATORS, '1');
  assert.match(values.RAZORPAY_KEY_ID, /^rzp_test_[A-Za-z0-9]{14}$/);
  assert.match(values.AWS_ACCESS_KEY_ID, /^AKIAUATEMU[A-Z0-9]{10}$/);
  assert.match(values.UATENV_EMULATOR_IMAGE, /^node:20-alpine@sha256:[0-9a-f]{64}$/);
  assert.match(values.UATENV_MAILPIT_IMAGE, /^axllent\/mailpit:[\w.-]+@sha256:[0-9a-f]{64}$/);
  assert.equal(values.PROVIDER_MODE, 'sandbox', 'global provider mode stays sandbox');

  // The FCM pair matches: sign with the private half, verify with the public half.
  const pem = (v) => v.replace(/\\n/g, '\n');
  const signer = createSign('RSA-SHA256');
  signer.update('uat');
  const sig = signer.sign(pem(values.FCM_PRIVATE_KEY));
  const verifier = createVerify('RSA-SHA256');
  verifier.update('uat');
  assert.ok(verifier.verify(pem(values.FCM_EMULATOR_PUBLIC_KEY), sig));

  // No generated value appears in any output (names only).
  const output = [first, second].map((r) => `${r.stdout}${r.stderr}`).join('\n');
  for (const name of names) {
    const value = values[name];
    if (value.length < 12 || /^https?:\/\//.test(value) || /@sha256:/.test(value)) continue;
    assert.ok(!output.includes(value), `output leaks ${name}`);
  }

  const check = spawnSync('bash', [GENERATOR, '--check'], { env, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  chmodSync(file, 0o644);
  const badMode = spawnSync('bash', [GENERATOR, '--check'], { env, encoding: 'utf8' });
  assert.notEqual(badMode.status, 0);
});
