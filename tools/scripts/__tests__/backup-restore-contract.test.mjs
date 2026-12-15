#!/usr/bin/env node
/**
 * PRC-L383 — backups hold child data: no plaintext may be left on disk.
 *
 * Stubbed pg_dump / pg_restore / psql / age on PATH and temp dirs; no database.
 *   1. pg-backup.sh with BACKUP_ENCRYPT=1 and a missing, empty or placeholder
 *      recipient exits non-zero before pg_dump runs and leaves no dump.
 *   2. A failure after the dump (encryption fails) removes the plaintext dump.
 *   3. pg-restore.sh decrypts into a pipe: killed with SIGKILL mid-decrypt it
 *      leaves no decrypted copy; a normal run feeds pg_restore on stdin and
 *      writes no plaintext file.
 *
 * Run with: node --test tools/scripts/__tests__/backup-restore-contract.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const RECIPIENT = `age1${'q'.repeat(58)}`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'l383-contract-'));
  const bin = join(dir, 'bin');
  const tmp = join(dir, 'tmp');
  const out = join(dir, 'backups');
  for (const d of [bin, tmp, out]) mkdirSync(d);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // age: -r must look like a real X25519 recipient (age1 + 58 bech32 chars);
  // -e copies input to -o (or stdout); -d streams AGE_PLAINTEXT, or writes it
  // to -o, then waits for AGE_HOLD seconds (the window the kill test uses).
  stub(
    'age',
    `echo "age $*" >> '${log}'
mode=""; r=""; o=""; i=""
while [ $# -gt 0 ]; do
  case "$1" in
    -e) mode=e; shift ;; -d) mode=d; shift ;;
    -r) r="$2"; shift 2 ;; -i) shift 2 ;; -o) o="$2"; shift 2 ;;
    *) i="$1"; shift ;;
  esac
done
if [ "$mode" = e ]; then
  [[ "$r" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] || { echo "age: malformed recipient" >&2; exit 1; }
  [ "\${AGE_ENCRYPT_FAIL:-0}" = 0 ] || [ -z "$o" ] || exit 1
  if [ -n "$o" ]; then cat "\${i:-/dev/stdin}" > "$o"; else cat "\${i:-/dev/stdin}" >/dev/null; fi
  exit 0
fi
plain="PGDMP-plaintext-child-data"
if [ -n "$o" ]; then printf '%s' "$plain" > "$o"; else printf '%s' "$plain"; fi
touch '${dir}/decrypt-started'
sleep "\${AGE_HOLD:-0}"`,
  );
  return { dir, bin, tmp, out, log, stub };
}

function runBackup(env) {
  const sb = sandbox();
  sb.stub('psql', 'echo true');
  sb.stub(
    'pg_dump',
    `echo "pg_dump" >> '${sb.log}'
for a in "$@"; do case "$a" in --file=*) f="\${a#--file=}" ;; esac; done
{ printf 'PGDMP'; head -c 4096 /dev/zero; } > "$f"`,
  );
  sb.stub('pg_restore', 'exit 0');
  const res = spawnSync('bash', [join(ROOT, 'tools/scripts/pg-backup.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.bin}:${process.env.PATH}`,
      TMPDIR: sb.tmp,
      DATABASE_URL: 'postgresql://backup@db.invalid/proctira',
      BACKUP_DIR: sb.out,
      ...env,
    },
  });
  const kept = readdirSync(sb.out);
  const calls = readFileSync(sb.log, 'utf8').split('\n').filter(Boolean);
  rmSync(sb.dir, { recursive: true, force: true });
  return { ...res, kept, calls };
}

for (const [label, recipient] of [
  ['missing', undefined],
  ['empty', ''],
  ['whitespace', '  '],
  ['placeholder', 'CHANGE_ME'],
  ['truncated', 'age1qqqq'],
]) {
  test(`pg-backup.sh BACKUP_ENCRYPT=1 with a ${label} recipient refuses before pg_dump`, () => {
    const env = { BACKUP_ENCRYPT: '1' };
    if (recipient !== undefined) env.BACKUP_AGE_RECIPIENT = recipient;
    const r = runBackup(env);
    assert.notEqual(r.status, 0, r.stdout);
    assert.match(r.stderr, /refusing to dump/);
    assert.ok(!r.calls.includes('pg_dump'), 'pg_dump must not run');
    assert.deepEqual(r.kept, [], 'no dump of any kind is left');
  });
}

test('pg-backup.sh removes the plaintext dump when encryption fails after the dump', () => {
  const r = runBackup({
    BACKUP_ENCRYPT: '1',
    BACKUP_AGE_RECIPIENT: RECIPIENT,
    AGE_ENCRYPT_FAIL: '1',
  });
  assert.notEqual(r.status, 0);
  assert.ok(r.calls.includes('pg_dump'));
  assert.deepEqual(
    r.kept.filter((f) => f.endsWith('.dump')),
    [],
    'no plaintext dump left',
  );
});

test('pg-backup.sh with a valid recipient keeps only the encrypted artifact', () => {
  const r = runBackup({ BACKUP_ENCRYPT: '1', BACKUP_AGE_RECIPIENT: RECIPIENT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.kept.length, 1);
  assert.match(r.kept[0], /\.dump\.age$/);
});

function restoreSandbox() {
  const sb = sandbox();
  const artifact = join(sb.dir, 'proctira-20260101T000000Z.dump.age');
  writeFileSync(artifact, 'age-ciphertext');
  sb.stub(
    'psql',
    `case "$*" in *current_database*) echo drill ;; *information_schema.tables*) echo 5 ;; *) echo ok ;; esac`,
  );
  // pg_restore: record argv and what arrived on stdin.
  sb.stub(
    'pg_restore',
    `n=$(ls '${sb.dir}' | grep -c '^pgr-' || true)
printf '%s\\n' "$*" > '${sb.dir}'/pgr-$n.args
cat > '${sb.dir}'/pgr-$n.stdin`,
  );
  const env = {
    PATH: `${sb.bin}:${process.env.PATH}`,
    TMPDIR: sb.tmp,
    DATABASE_URL: 'postgresql://migrator@db.invalid/drill',
    RESTORE_CONFIRM_DB: 'drill',
    RESTORE_SKIP_ERASURE_REAPPLY: '1',
    BACKUP_AGE_IDENTITY: 'AGE-SECRET-KEY-1TESTONLYNOTAREALKEY',
  };
  return { sb, artifact, env };
}

test('pg-restore.sh feeds pg_restore from the decrypt pipe and writes no plaintext file', () => {
  const { sb, artifact, env } = restoreSandbox();
  const res = spawnSync('bash', [join(ROOT, 'tools/scripts/pg-restore.sh'), artifact], {
    encoding: 'utf8',
    env,
  });
  const runs = readdirSync(sb.dir)
    .filter((f) => f.endsWith('.args'))
    .sort()
    .map((f) => ({
      args: readFileSync(join(sb.dir, f), 'utf8').trim(),
      stdin: readFileSync(join(sb.dir, f.replace('.args', '.stdin')), 'utf8'),
    }));
  const leftovers = readdirSync(sb.tmp);
  rmSync(sb.dir, { recursive: true, force: true });
  assert.equal(res.status, 0, res.stderr);
  const restore = runs.find((r) => r.args.includes('--dbname='));
  assert.ok(restore, JSON.stringify(runs));
  assert.equal(restore.stdin, 'PGDMP-plaintext-child-data', 'plaintext arrives on stdin');
  assert.ok(!restore.args.includes(artifact), 'no file argument: input is the pipe');
  assert.ok(
    runs.some((r) => /^--list/.test(r.args)),
    'full decrypt pass before --clean',
  );
  assert.deepEqual(leftovers, [], 'no decrypted copy in TMPDIR');
});

test('pg-restore.sh killed with SIGKILL mid-decrypt leaves no decrypted copy', async () => {
  const { sb, artifact, env } = restoreSandbox();
  const child = spawn('bash', [join(ROOT, 'tools/scripts/pg-restore.sh'), artifact], {
    env: { ...env, AGE_HOLD: '30' },
    detached: true,
    stdio: 'ignore',
  });
  const started = join(sb.dir, 'decrypt-started');
  for (let i = 0; i < 200 && !existsSync(started); i++) await sleep(25);
  assert.ok(existsSync(started), 'decrypt started');
  process.kill(-child.pid, 'SIGKILL');
  await new Promise((r) => child.on('exit', r));
  const leftovers = readdirSync(sb.tmp);
  rmSync(sb.dir, { recursive: true, force: true });
  assert.deepEqual(leftovers, [], `decrypted child data left behind: ${leftovers}`);
});
