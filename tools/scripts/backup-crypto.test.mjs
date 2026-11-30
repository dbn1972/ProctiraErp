/**
 * PRC-L383 — backup-crypto.sh must not silently keep plaintext dumps, and the
 * offsite upload must tolerate empty SSE/Object Lock arrays under `set -u`.
 * Uses PATH stubs; no database, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const crypto = resolve(here, 'backup-crypto.sh');

function withSandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'l383-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bash(dir, snippet, env = {}) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail; source "${crypto}"; ${snippet}`], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, ...env },
  });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
}

test('no recipient and no opt-in refuses and removes the plaintext dump', () =>
  withSandbox((dir) => {
    const dump = join(dir, 'x.dump');
    writeFileSync(dump, 'plain');
    const r = bash(dir, `backup_encrypt_if_configured "${dump}"`);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /refusing to keep an unencrypted dump/);
    assert.equal(existsSync(dump), false, 'plaintext dump must not be left behind');
  }));

test('BACKUP_ALLOW_PLAINTEXT=1 keeps the dump with a warning', () =>
  withSandbox((dir) => {
    const dump = join(dir, 'x.dump');
    writeFileSync(dump, 'plain');
    const r = bash(dir, `backup_encrypt_if_configured "${dump}"`, { BACKUP_ALLOW_PLAINTEXT: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, dump);
    assert.match(r.stderr, /WARNING: BACKUP_ALLOW_PLAINTEXT=1/);
  }));

test('BACKUP_ENCRYPT=1 without recipient still fails even with plaintext opt-in', () =>
  withSandbox((dir) => {
    const dump = join(dir, 'x.dump');
    writeFileSync(dump, 'plain');
    const r = bash(dir, `backup_encrypt_if_configured "${dump}"`, {
      BACKUP_ENCRYPT: '1',
      BACKUP_ALLOW_PLAINTEXT: '1',
    });
    assert.notEqual(r.status, 0);
  }));

test('offsite s3 upload passes no empty args when SSE/Object Lock are unset', () =>
  withSandbox((dir) => {
    const log = join(dir, 'aws.log');
    const aws = join(dir, 'aws');
    writeFileSync(aws, `#!/usr/bin/env bash\nprintf '%s\\n' "$#" "$@" > "${log}"\n`);
    chmodSync(aws, 0o755);
    const file = join(dir, 'x.dump.age');
    writeFileSync(file, 'cipher');
    const r = bash(dir, `backup_offsite_sync "${file}"`, {
      BACKUP_OFFSITE_URI: 's3://bucket/prefix/',
      BACKUP_ENCRYPT: '1',
    });
    assert.equal(r.status, 0, r.stderr);
    const [argc, ...argv] = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(argc, '4', `argv=${argv.join(' ')}`);
    assert.deepEqual(argv, ['s3', 'cp', file, 's3://bucket/prefix/x.dump.age']);
  }));
/**
 * prod-readiness rehearsal R2: the real aws CLI rejected the old argv
 * (`aws s3 cp ... --server-side-encryption ... --object-lock-mode ...` →
 * "Unknown options"), so every production offsite upload failed. `s3 cp` takes
 * --sse; Object Lock is set with s3api put-object-retention and read back.
 */
function offsiteWithStub(dir, env, readBackMode) {
  const log = join(dir, 'aws.log');
  const aws = join(dir, 'aws');
  writeFileSync(
    aws,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n` +
      `case "$*" in *get-object-retention*) echo "${readBackMode}" ;; esac\n`,
  );
  chmodSync(aws, 0o755);
  const file = join(dir, 'x.dump.age');
  writeFileSync(file, 'cipher');
  const r = bash(dir, `backup_offsite_sync "${file}"`, {
    BACKUP_OFFSITE_URI: 's3://bucket/prefix/',
    BACKUP_ENCRYPT: '1',
    ...env,
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { r, calls, file };
}
test('offsite upload uses s3 cp --sse and s3api Object Lock retention, read back', () =>
  withSandbox((dir) => {
    const { r, calls, file } = offsiteWithStub(
      dir,
      {
        BACKUP_S3_SSE: 'aws:kms',
        BACKUP_S3_SSE_KMS_KEY_ID: 'alias/backups',
        BACKUP_S3_OBJECT_LOCK_MODE: 'GOVERNANCE',
        BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS: '35',
      },
      'GOVERNANCE',
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(calls.length, 3, calls.join('\n'));
    assert.equal(
      calls[0],
      `s3 cp ${file} s3://bucket/prefix/x.dump.age --sse aws:kms --sse-kms-key-id alias/backups`,
    );
    assert.doesNotMatch(calls[0], /--server-side-encryption|--object-lock/);
    assert.match(
      calls[1],
      /^s3api put-object-retention --bucket bucket --key prefix\/x\.dump\.age --retention Mode=GOVERNANCE,RetainUntilDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
    );
    assert.match(
      calls[2],
      /^s3api get-object-retention --bucket bucket --key prefix\/x\.dump\.age /,
    );
  }));
test('offsite upload fails closed when the object does not carry the Object Lock mode', () =>
  withSandbox((dir) => {
    const { r } = offsiteWithStub(
      dir,
      { BACKUP_S3_OBJECT_LOCK_MODE: 'COMPLIANCE', BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS: '35' },
      'None',
    );
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Object Lock mode 'None', expected COMPLIANCE/);
  }));
