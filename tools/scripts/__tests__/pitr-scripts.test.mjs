/**
 * PRT-T04-1 — point-in-time recovery scripts: pg-wal-ship.sh,
 * pg-basebackup.sh and pg-pitr-restore.sh. PATH stubs for age, aws and
 * pg_basebackup; real bash, gzip and tar. No database, no network.
 * The live end-to-end proof is tools/scripts/pitr-drill.sh (restore-drill.yml).
 * Run with: node --test tools/scripts/__tests__/pitr-scripts.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAL_SHIP = join(scripts, 'pg-wal-ship.sh');
const BASEBACKUP = join(scripts, 'pg-basebackup.sh');
const PITR_RESTORE = join(scripts, 'pg-pitr-restore.sh');
const RECIPIENT = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';

function sandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'prt-t04-pitr-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stub(dir, name, body) {
  const p = join(dir, 'bin', name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  chmodSync(p, 0o755);
}

/**
 * age stub: `-e` copies stdin (or the input file) to -o with an AGE: header;
 * `-d` strips it. A recipient that does not start with age1 is rejected.
 * aws stub: an in-memory bucket under $dir/s3 plus a call log.
 */
function installStubs(dir) {
  mkdirSync(join(dir, 's3'), { recursive: true });
  stub(
    dir,
    'age',
    `mode=''; out=''; in=''
while (($#)); do
  case "$1" in
    -e) mode=e ;;
    -d) mode=d ;;
    -r) [[ "$2" == age1* ]] || { echo "age: malformed recipient" >&2; exit 1; }; shift ;;
    -i) shift ;;
    -o) out="$2"; shift ;;
    *) in="$1" ;;
  esac
  shift
done
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
if [[ -n "$in" ]]; then cat "$in" >"$tmp"; else cat >"$tmp"; fi
if [[ "$mode" == e ]]; then
  if [[ -n "$out" ]]; then { printf 'AGE:'; cat "$tmp"; } >"$out"; else { printf 'AGE:'; cat "$tmp"; }; fi
else
  [[ "$(head -c 4 "$tmp")" == AGE: ]] || { echo "age: bad header" >&2; exit 1; }
  if [[ -n "$out" ]]; then tail -c +5 "$tmp" >"$out"; else tail -c +5 "$tmp"; fi
fi`,
  );
  stub(
    dir,
    'aws',
    `S3="${join(dir, 's3')}"
printf '%s\\n' "$*" >>"${join(dir, 'aws.log')}"
[[ -z "\${STUB_AWS_FAIL:-}" || "$*" != *"\${STUB_AWS_FAIL}"* ]] || { echo "aws: injected failure" >&2; exit 255; }
arg() { local want="$1"; shift; while (($#)); do [[ "$1" == "$want" ]] && { echo "$2"; return; }; shift; done; }
if [[ "$1 $2" == "s3api put-object" ]]; then
  b="$(arg --bucket "$@")"; k="$(arg --key "$@")"; body="$(arg --body "$@")"
  mkdir -p "$S3/$b/$(dirname "$k")"; cp "$body" "$S3/$b/$k"
  arg --object-lock-mode "$@" >"$S3/$b/$k.lock"
elif [[ "$1 $2" == "s3api head-object" ]]; then
  b="$(arg --bucket "$@")"; k="$(arg --key "$@")"
  [[ -f "$S3/$b/$k" ]] || { echo "Not Found" >&2; exit 254; }
  if [[ -n "\${STUB_HEAD_SIZE:-}" ]]; then echo "$STUB_HEAD_SIZE"; else wc -c <"$S3/$b/$k" | tr -d ' '; fi
elif [[ "$1 $2" == "s3api get-object-retention" ]]; then
  b="$(arg --bucket "$@")"; k="$(arg --key "$@")"; cat "$S3/$b/$k.lock"
elif [[ "$1 $2" == "s3api list-objects-v2" ]]; then
  b="$(arg --bucket "$@")"; p="$(arg --prefix "$@")"
  keys="$(cd "$S3/$b" 2>/dev/null && find . -type f ! -name '*.lock' | sed 's|^\\./||' | grep "^$p" | sort | tr '\\n' '\\t' || true)"
  [[ -n "$keys" ]] && echo "\${keys%$'\\t'}" || echo None
elif [[ "$1 $2" == "s3 cp" && "$4" == "-" ]]; then
  u="\${3#s3://}"; cat "$S3/$u"
else
  echo "aws stub: unhandled $*" >&2; exit 2
fi`,
  );
}

function run(dir, script, args = [], env = {}, input) {
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    input,
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, ...env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const awsCalls = (dir) =>
  existsSync(join(dir, 'aws.log'))
    ? readFileSync(join(dir, 'aws.log'), 'utf8').trim().split('\n')
    : [];

// ---- pg-wal-ship.sh ---------------------------------------------------------

function walEnv(dir, extra = {}) {
  const archive = join(dir, 'archive');
  mkdirSync(archive, { recursive: true });
  return {
    archive,
    env: {
      PITR_OFFSITE_URI: 's3://offsite/proctira/pitr/',
      BACKUP_AGE_RECIPIENT: RECIPIENT,
      WAL_ARCHIVE_DIR: archive,
      WAL_SHIP_HEARTBEAT: join(dir, 'heartbeat'),
      BACKUP_S3_OBJECT_LOCK_MODE: 'GOVERNANCE',
      BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS: '35',
      ...extra,
    },
  };
}

test('pg-wal-ship: refuses to start without an age recipient (WAL never ships plaintext)', () =>
  sandbox((dir) => {
    installStubs(dir);
    const { archive, env } = walEnv(dir, { BACKUP_AGE_RECIPIENT: '', BACKUP_ALLOW_PLAINTEXT: '1' });
    writeFileSync(join(archive, '000000010000000000000003'), 'wal');
    const r = run(dir, WAL_SHIP, ['--once'], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /BACKUP_AGE_RECIPIENT is required/);
    assert.deepEqual(awsCalls(dir), []);
    assert.equal(existsSync(join(archive, '000000010000000000000003')), true);
  }));

test('pg-wal-ship --once: ships finished files encrypted with Object Lock, then deletes them', () =>
  sandbox((dir) => {
    installStubs(dir);
    const { archive, env } = walEnv(dir);
    writeFileSync(join(archive, '000000010000000000000003'), 'segment-3');
    writeFileSync(join(archive, '00000002.history'), 'history');
    writeFileSync(join(archive, '000000010000000000000004.part'), 'still copying');
    writeFileSync(join(archive, 'notes.txt'), 'not wal');
    const r = run(dir, WAL_SHIP, ['--once'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /shipped 000000010000000000000003 \d+/);
    assert.match(r.stdout, /shipped 00000002\.history \d+/);
    assert.deepEqual(readdirSync(archive).sort(), ['000000010000000000000004.part', 'notes.txt']);
    const obj = join(dir, 's3/offsite/proctira/pitr/wal/000000010000000000000003.gz.age');
    const body = readFileSync(obj);
    assert.equal(body.subarray(0, 4).toString(), 'AGE:', 'object is the age output');
    assert.equal(
      spawnSync('gunzip', ['-c'], { input: body.subarray(4) }).stdout.toString(),
      'segment-3',
    );
    assert.equal(readFileSync(`${obj}.lock`, 'utf8').trim(), 'GOVERNANCE');
    const put = awsCalls(dir).find(
      (c) => c.includes('put-object') && c.includes('000000010000000000000003'),
    );
    assert.match(put, /--object-lock-mode GOVERNANCE --object-lock-retain-until-date \S+/);
    assert.equal(existsSync(join(dir, 'heartbeat')), true);
  }));

test('pg-wal-ship --once: a size mismatch keeps the local file and fails the pass', () =>
  sandbox((dir) => {
    installStubs(dir);
    const { archive, env } = walEnv(dir, { STUB_HEAD_SIZE: '1' });
    writeFileSync(join(archive, '000000010000000000000003'), 'segment-3');
    const r = run(dir, WAL_SHIP, ['--once'], env);
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /offsite size '1', expected \d+; keeping/);
    assert.equal(existsSync(join(archive, '000000010000000000000003')), true);
    assert.equal(existsSync(join(dir, 'heartbeat')), false, 'no heartbeat after a failed pass');
  }));

test('pg-wal-ship --once: an upload failure keeps the file for the next pass', () =>
  sandbox((dir) => {
    installStubs(dir);
    const { archive, env } = walEnv(dir, { STUB_AWS_FAIL: 'put-object' });
    writeFileSync(join(archive, '000000010000000000000003'), 'segment-3');
    const r = run(dir, WAL_SHIP, ['--once'], env);
    assert.equal(r.status, 1);
    assert.equal(existsSync(join(archive, '000000010000000000000003')), true);
  }));

// ---- pg-basebackup.sh -------------------------------------------------------

const baseEnv = (extra = {}) => ({
  PITR_OFFSITE_URI: 's3://offsite/proctira/pitr',
  BACKUP_AGE_RECIPIENT: RECIPIENT,
  BACKUP_S3_OBJECT_LOCK_MODE: 'GOVERNANCE',
  BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS: '35',
  ...extra,
});

test('pg-basebackup -: encrypts stdin, uploads base/base-<UTC>.tar.gz.age with Object Lock', () =>
  sandbox((dir) => {
    installStubs(dir);
    const r = run(dir, BASEBACKUP, ['-'], baseEnv(), 'x'.repeat(4096));
    assert.equal(r.status, 0, r.stderr);
    const uri = r.stdout.trim().split('\n').pop();
    assert.match(uri, /^s3:\/\/offsite\/proctira\/pitr\/base\/base-\d{8}T\d{6}Z\.tar\.gz\.age$/);
    const obj = join(dir, 's3', uri.slice('s3://'.length));
    assert.equal(readFileSync(obj, 'utf8'), `AGE:${'x'.repeat(4096)}`);
    assert.equal(readFileSync(`${obj}.lock`, 'utf8').trim(), 'GOVERNANCE');
    const leftovers = readdirSync(dir).filter((f) => f.startsWith('tmp.'));
    assert.deepEqual(leftovers, [], 'the local ciphertext is removed');
  }));

test('pg-basebackup: refuses without a recipient, and refuses a near-empty stream', () =>
  sandbox((dir) => {
    installStubs(dir);
    const noKey = run(
      dir,
      BASEBACKUP,
      ['-'],
      baseEnv({ BACKUP_AGE_RECIPIENT: ' ' }),
      'x'.repeat(4096),
    );
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.stderr, /BACKUP_AGE_RECIPIENT is required/);
    const tiny = run(dir, BASEBACKUP, ['-'], baseEnv(), 'x');
    assert.notEqual(tiny.status, 0);
    assert.match(tiny.stderr, /suspiciously small/);
    assert.deepEqual(awsCalls(dir), []);
  }));

test('pg-basebackup: runs pg_basebackup tar/gzip with WAL left to the archive (-X none)', () =>
  sandbox((dir) => {
    installStubs(dir);
    stub(
      dir,
      'pg_basebackup',
      `printf '%s\\n' "$*" >"${join(dir, 'pgbb.args')}"; head -c 4096 /dev/zero`,
    );
    const r = run(
      dir,
      BASEBACKUP,
      [],
      baseEnv({ BASEBACKUP_DATABASE_URL: 'postgresql://repl@db/postgres' }),
    );
    assert.equal(r.status, 0, r.stderr);
    const args = readFileSync(join(dir, 'pgbb.args'), 'utf8');
    assert.match(args, /-d postgresql:\/\/repl@db\/postgres -D - -Ft -X none -c fast -z /);
  }));

// ---- pg-pitr-restore.sh -----------------------------------------------------

const START_WAL = '000000010000000000000005';

/** Seeds the stub bucket with two base backups and a WAL archive. */
function seedOffsite(dir) {
  const root = join(dir, 's3/offsite/proctira/pitr');
  mkdirSync(join(root, 'base'), { recursive: true });
  mkdirSync(join(root, 'wal'), { recursive: true });
  const age = (buf) => Buffer.concat([Buffer.from('AGE:'), buf]);
  // Both bases start at START_WAL; the label tells them apart.
  for (const ts of ['20261219T150000Z', '20261219T170000Z']) {
    const src = join(dir, `basesrc-${ts}`);
    mkdirSync(src);
    writeFileSync(
      join(src, 'backup_label'),
      `START WAL LOCATION: 0/5000028 (file ${START_WAL})\nCHECKPOINT LOCATION: 0/5000060\nLABEL: proctira ${ts}\n`,
    );
    writeFileSync(join(src, 'PG_VERSION'), '16\n');
    writeFileSync(join(src, 'postgresql.auto.conf'), '# Do not edit this file manually!\n');
    const tgz = spawnSync('tar', ['-czf', '-', '-C', src, '.'], { maxBuffer: 1 << 24 }).stdout;
    writeFileSync(join(root, `base/base-${ts}.tar.gz.age`), age(tgz));
  }
  const gz = (s) => spawnSync('gzip', ['-c'], { input: s }).stdout;
  for (const name of [
    '000000010000000000000004',
    START_WAL,
    '000000010000000000000006',
    '000000010000000000000005.00000028.backup',
    '00000002.history',
    '000000020000000000000006',
  ]) {
    writeFileSync(join(root, `wal/${name}.gz.age`), age(gz(`wal ${name}`)));
  }
}

const restoreEnv = (dir, extra = {}) => {
  const pgdata = join(dir, 'pgdata');
  mkdirSync(pgdata, { recursive: true });
  return {
    pgdata,
    env: {
      PITR_OFFSITE_URI: 's3://offsite/proctira/pitr/',
      PITR_PGDATA: pgdata,
      BACKUP_AGE_IDENTITY: 'AGE-SECRET-KEY-1TEST',
      ...extra,
    },
  };
};

test('pg-pitr-restore: stages the base started before T, WAL from its start, and recovery to T', () =>
  sandbox((dir) => {
    installStubs(dir);
    seedOffsite(dir);
    const { pgdata, env } = restoreEnv(dir);
    const r = run(dir, PITR_RESTORE, ['2026-12-19 16:09:04.872Z'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stdout,
      /^base=base\/base-20261219T150000Z\.tar\.gz\.age$/m,
      'newest base before T',
    );
    assert.match(r.stdout, new RegExp(`^baseStartWal=${START_WAL}$`, 'm'));
    assert.match(r.stdout, /^walFiles=4$/m);
    assert.match(r.stdout, /^target=2026-12-19 16:09:04\.872\+00:00$/m);
    assert.deepEqual(readdirSync(join(pgdata, 'pitr-wal')).sort(), [
      START_WAL,
      '000000010000000000000006',
      '00000002.history',
      '000000020000000000000006',
    ]);
    assert.equal(readFileSync(join(pgdata, 'pitr-wal', START_WAL), 'utf8'), `wal ${START_WAL}`);
    assert.match(
      readFileSync(join(pgdata, 'backup_label'), 'utf8'),
      /LABEL: proctira 20261219T150000Z/,
    );
    const conf = readFileSync(join(pgdata, 'postgresql.auto.conf'), 'utf8');
    assert.match(conf, /^restore_command = 'cp pitr-wal\/%f "%p"'$/m);
    assert.match(conf, /^recovery_target_time = '2026-12-19 16:09:04\.872\+00:00'$/m);
    assert.match(conf, /^recovery_target_timeline = 'latest'$/m);
    assert.match(conf, /^recovery_target_action = 'promote'$/m);
    assert.equal(existsSync(join(pgdata, 'recovery.signal')), true);
    assert.equal(
      readdirSync(dir).filter((f) => f.startsWith('tmp.')).length,
      0,
      'identity copy removed',
    );
  }));

test('pg-pitr-restore latest: newest base, no recovery_target_time, timeline current on request', () =>
  sandbox((dir) => {
    installStubs(dir);
    seedOffsite(dir);
    const { pgdata, env } = restoreEnv(dir, { PITR_TIMELINE: 'current' });
    const r = run(dir, PITR_RESTORE, ['latest'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^base=base\/base-20261219T170000Z\.tar\.gz\.age$/m);
    const conf = readFileSync(join(pgdata, 'postgresql.auto.conf'), 'utf8');
    assert.doesNotMatch(conf, /^recovery_target_time =/m);
    assert.match(conf, /^recovery_target_timeline = 'current'$/m);
  }));

test('pg-pitr-restore: rejects targets without a zone, quote injection and a non-empty PGDATA', () =>
  sandbox((dir) => {
    installStubs(dir);
    seedOffsite(dir);
    const { pgdata, env } = restoreEnv(dir);
    for (const bad of ['2026-12-19 16:09:04', "2026-12-19 16:09:04+00'; DROP", 'yesterday']) {
      const r = run(dir, PITR_RESTORE, [bad], env);
      assert.notEqual(r.status, 0, bad);
      assert.match(r.stderr, /target must be 'latest' or/, bad);
    }
    writeFileSync(join(pgdata, 'PG_VERSION'), '16');
    const r = run(dir, PITR_RESTORE, ['latest'], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /is not empty/);
    assert.deepEqual(awsCalls(dir), []);
  }));

test('pg-pitr-restore: a failed WAL listing aborts instead of promoting at the base backup', () =>
  sandbox((dir) => {
    installStubs(dir);
    seedOffsite(dir);
    const { pgdata, env } = restoreEnv(dir, { STUB_AWS_FAIL: '--prefix proctira/pitr/wal/' });
    const r = run(dir, PITR_RESTORE, ['latest'], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /cannot list s3:\/\/offsite\/proctira\/pitr\/wal\//);
    assert.equal(existsSync(join(pgdata, 'recovery.signal')), false);
  }));

test('pg-pitr-restore: no WAL from the base start on is an error', () =>
  sandbox((dir) => {
    installStubs(dir);
    seedOffsite(dir);
    rmSync(join(dir, 's3/offsite/proctira/pitr/wal'), { recursive: true });
    const { pgdata, env } = restoreEnv(dir);
    const r = run(dir, PITR_RESTORE, ['latest'], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no WAL under .* from 000000010000000000000005 on/);
    assert.equal(existsSync(join(pgdata, 'recovery.signal')), false);
  }));
