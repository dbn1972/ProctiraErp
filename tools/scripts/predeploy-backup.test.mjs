#!/usr/bin/env node
/**
 * PRC-M258 (owner-tracks DR4-5) — behaviour tests for the pre-deploy backup.
 *
 * predeploy-backup.sh with stubbed kubectl / psql:
 *   - no pg-backup CronJob: continue only when the migrator sees a fresh
 *     database (0 application tables); any table, a failed query, a missing
 *     MIGRATOR_DATABASE_URL or a failed CronJob list fails closed;
 *   - there is no env bypass (the old ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true);
 *   - with the CronJob, a Complete Job reports the artifact.
 * pg-backup.sh with stubbed psql / pg_dump / pg_restore / age:
 *   - exits non-zero and keeps nothing when `pg_restore --list` cannot read
 *     the dump, so a Complete backup Job implies a readable archive.
 *
 * Run with: node --test tools/scripts/predeploy-backup.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'predeploy-backup-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  return { dir, bin, log, stub };
}

function runPredeploy(env) {
  const sb = sandbox();
  sb.stub(
    'kubectl',
    `echo "kubectl $*" >> '${sb.log}'
case "$1 $2" in
  "get cronjob") [ "\${KUBECTL_LIST_STATUS:-0}" = 0 ] || exit 1; printf '%s\\n' "\${KUBECTL_CRONJOBS:-}" ;;
  "create job") ;;
  "get job") printf 'Complete=True ' ;;
  "logs job/"*) printf '==> Dump OK (4096 bytes, pg_restore --list verified): /backups/proctira-20260101T000000Z.dump\\n/backups/proctira-20260101T000000Z.dump.age\\n' ;;
esac`,
  );
  sb.stub(
    'psql',
    `echo "psql $*" >> '${sb.log}'; [ "\${PSQL_STATUS:-0}" = 0 ] || exit 1; echo "\${PSQL_TABLES:-0}"`,
  );
  const res = spawnSync('bash', [join(ROOT, 'tools/scripts/predeploy-backup.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.bin}:${process.env.PATH}`,
      ENVIRONMENT: 'production',
      HEAD_SHA: SHA,
      RUN_ID: '42',
      RUN_ATTEMPT: '1',
      PREDEPLOY_BACKUP_POLL: '1',
      ...env,
    },
  });
  const calls = readFileSync(sb.log, 'utf8').split('\n').filter(Boolean);
  rmSync(sb.dir, { recursive: true, force: true });
  return { ...res, calls };
}

const MIGRATOR = { MIGRATOR_DATABASE_URL: 'postgresql://migrator@db.invalid/proctira' };
const created = (r) => r.calls.some((c) => c.startsWith('kubectl create job'));

test('no CronJob + fresh database (0 application tables) continues without a Job', () => {
  const r = runPredeploy({ ...MIGRATOR, PSQL_TABLES: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /fresh database \(0 application tables\)/);
  assert.match(r.stdout, /^artifact=$/m);
  assert.ok(
    r.calls.some((c) => c.startsWith('psql ')),
    'the migrator was asked',
  );
  assert.ok(!created(r));
});

test('no CronJob + application tables fails closed', () => {
  const r = runPredeploy({ ...MIGRATOR, PSQL_TABLES: '261' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /261 application table\(s\); refusing to migrate/);
});

test('the old env bypass no longer skips the backup', () => {
  const r = runPredeploy({
    ...MIGRATOR,
    PSQL_TABLES: '261',
    ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP: 'true',
  });
  assert.notEqual(r.status, 0, 'ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP=true must not bypass');
  assert.ok(!created(r));
});

test('no CronJob fails closed without MIGRATOR_DATABASE_URL or when the query fails', () => {
  const unset = runPredeploy({});
  assert.notEqual(unset.status, 0);
  assert.match(unset.stderr, /MIGRATOR_DATABASE_URL is unset/);
  const failed = runPredeploy({ ...MIGRATOR, PSQL_STATUS: '1' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /fresh-database query failed/);
});

test('a failed CronJob list is an error, not "no CronJob"', () => {
  const r = runPredeploy({ ...MIGRATOR, PSQL_TABLES: '0', KUBECTL_LIST_STATUS: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not list CronJobs/);
  assert.ok(!r.calls.some((c) => c.startsWith('psql ')));
});

test('with the CronJob, a Complete Job reports the artifact', () => {
  const r = runPredeploy({ KUBECTL_CRONJOBS: 'cronjob.batch/proctira-platform-pg-backup' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(created(r));
  assert.match(r.stdout, /^artifact=\/backups\/proctira-20260101T000000Z\.dump\.age$/m);
});

function runPgBackup(listStatus) {
  const sb = sandbox();
  const out = join(sb.dir, 'out');
  mkdirSync(out);
  sb.stub('psql', 'echo true');
  sb.stub(
    'pg_dump',
    `for a in "$@"; do case "$a" in --file=*) f="\${a#--file=}" ;; esac; done
{ printf 'PGDMP'; head -c 4096 /dev/zero; } > "$f"`,
  );
  sb.stub('pg_restore', `echo "pg_restore $*" >> '${sb.log}'; exit ${listStatus}`);
  sb.stub(
    'age',
    `while [ $# -gt 0 ]; do case "$1" in -o) o="$2"; shift 2 ;; -e|-r) [ "$1" = -r ] && shift; shift ;; *) i="$1"; shift ;; esac; done
if [ -z "$o" ]; then cat >/dev/null; else cp "$i" "$o"; fi`,
  );
  const res = spawnSync('bash', [join(ROOT, 'tools/scripts/pg-backup.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.bin}:${process.env.PATH}`,
      DATABASE_URL: 'postgresql://backup@db.invalid/proctira',
      BACKUP_DIR: out,
      BACKUP_AGE_RECIPIENT: `age1${'q'.repeat(58)}`,
    },
  });
  const kept = readdirSync(out);
  const calls = readFileSync(sb.log, 'utf8').split('\n').filter(Boolean);
  rmSync(sb.dir, { recursive: true, force: true });
  return { ...res, kept, calls };
}

test('pg-backup.sh exits non-zero and keeps nothing when pg_restore --list fails', () => {
  const r = runPgBackup(1);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /pg_restore --list cannot read/);
  assert.deepEqual(r.kept, [], 'no plaintext or encrypted artifact is left');
});

test('pg-backup.sh keeps the encrypted artifact when pg_restore --list reads the dump', () => {
  const r = runPgBackup(0);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    r.calls.some((c) => c.startsWith('pg_restore --list ')),
    r.calls.join('\n'),
  );
  assert.equal(r.kept.length, 1);
  assert.match(r.kept[0], /^proctira-\d{8}T\d{6}Z\.dump\.age$/);
});
