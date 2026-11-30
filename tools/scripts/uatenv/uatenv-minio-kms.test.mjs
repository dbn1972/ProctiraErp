/**
 * UAT MinIO KMS key (ENV-MINIO-KMS, UAT E3 item 9). The report blob store writes with
 * SSE-S3, which MinIO refuses without a KMS key. UAT gives MinIO a static key that is
 * generated once, never regenerated (objects encrypted with it are unreadable without it),
 * passed to the minio service only, and kept in the encrypted nightly backup.
 *
 *   node --test tools/scripts/uatenv/uatenv-minio-kms.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = join(ROOT, 'tools/scripts/uatenv');
const src = (f) => readFileSync(join(HERE, f), 'utf8');
const KEY = 'MINIO_KMS_SECRET_KEY';
// MinIO static key format: <key name>:<base64 of 32 bytes>.
const KEY_FORMAT = /^[a-z0-9-]+:[A-Za-z0-9+/]{43}=$/;

const runSecrets = (home) =>
  spawnSync('bash', [join(HERE, 'uatenv-secrets.sh')], {
    env: { PATH: process.env.PATH, HOME: home, UATENV_HOME: home },
    encoding: 'utf8',
  });
const keyLines = (home) =>
  readFileSync(join(home, 'secrets/uatenv.env'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(`${KEY}=`));

test('uatenv-secrets.sh generates the MinIO KMS key once and never regenerates it', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-kms-'));
  try {
    const first = runSecrets(home);
    assert.equal(first.status, 0, first.stderr);
    const lines = keyLines(home);
    assert.equal(lines.length, 1, `${KEY} missing from secrets/uatenv.env`);
    const value = lines[0].slice(KEY.length + 1);
    assert.match(value, KEY_FORMAT);
    assert.equal(statSync(join(home, 'secrets/uatenv.env')).mode & 0o777, 0o600);
    assert.ok(!`${first.stdout}${first.stderr}`.includes(value.split(':')[1]), 'value printed');

    const second = runSecrets(home);
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(keyLines(home), lines, 'a re-run regenerated the key');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an existing MinIO KMS key from an earlier install or a restore is kept', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-kms-'));
  try {
    mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
    const restored = `${KEY}=uat-minio-sse:${Buffer.alloc(32, 7).toString('base64')}`;
    appendFileSync(join(home, 'secrets/uatenv.env'), `${restored}\n`, { mode: 0o600 });
    const run = runSecrets(home);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(keyLines(home), [restored]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('no script rewrites or deletes the MinIO KMS key', () => {
  for (const f of [
    'uatenv-secrets.sh',
    'uatenv-reset-data.sh',
    'uatenv-redeploy.sh',
    'uatenv-deploy.sh',
  ]) {
    const offenders = src(f)
      .split('\n')
      .filter((l) => l.includes(KEY) && /sed |grep -v|rm |>"\$U"|> "\$U"/.test(l));
    assert.deepEqual(offenders, [], `${f} rewrites ${KEY}`);
  }
});

test('only the minio service receives the key, and compose refuses to start without it', () => {
  const overlay = parse(
    readFileSync(join(ROOT, 'infrastructure/uat-ec2/docker-compose.uatenv.yml'), 'utf8').replace(
      / !(override|reset)\b/g,
      '',
    ),
  );
  assert.match(
    String(overlay.services.minio.environment?.[KEY]),
    /^\$\{MINIO_KMS_SECRET_KEY:\?.+\}$/,
  );
  for (const [name, svc] of Object.entries(overlay.services)) {
    if (name === 'minio') continue;
    assert.ok(!JSON.stringify(svc).includes(KEY), `${name} must not receive ${KEY}`);
  }
});

test('the nightly backup keeps the key gpg-encrypted, with no plaintext copy', () => {
  const b = src('uatenv-backup.sh');
  assert.match(b, /MINIO_KMS_SECRET_KEY/);
  assert.match(b, /secrets-\$TS\.env\.gpg/);
  assert.match(
    b,
    /gpg --batch --yes --trust-model always -r "\$BACKUP_GPG_RECIPIENT" -o "\$SEC_OUT"/,
  );
  assert.doesNotMatch(b, /secrets-\$TS\.env"? *(>|$)/m, 'no plaintext secrets file in backups/');
  assert.match(b, /-name 'secrets-\*\.env\.gpg' -mtime/);
});

test('UAT_ENVIRONMENT.md says how to restore the key before MinIO starts', () => {
  const doc = readFileSync(join(ROOT, 'docs/testing/uat/UAT_ENVIRONMENT.md'), 'utf8');
  assert.match(doc, /MINIO_KMS_SECRET_KEY/);
  assert.match(doc, /secrets-<ts>\.env\.gpg/);
  assert.match(doc, /before (the )?MinIO (container )?(starts|is started)/i);
});
