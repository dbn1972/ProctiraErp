/**
 * PRC-L380: apply-sql.sh run-level guards, exercised with a PATH psql stub so
 * no database is touched.
 *  - APPLY_SEEDS=1 with NODE_ENV/ENVIRONMENT=production exits 2.
 *  - A second run fails fast (exit 3) while another run holds the advisory lock.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(here, '..', 'apply-sql.sh');
const tmp = mkdtempSync(join(tmpdir(), 'apply-sql-guards-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Lock probe answers $STUB_LOCK; every other psql call is logged so the test
// can prove nothing ran after a refused lock.
const bin = join(tmp, 'bin');
const calls = join(tmp, 'psql-calls.log');
spawnSync('mkdir', ['-p', bin]);
writeFileSync(
  join(bin, 'psql'),
  `#!/usr/bin/env bash
while IFS= read -r line; do
  if [[ "$line" == *pg_try_advisory_lock* ]]; then echo "\${STUB_LOCK:-f}"; continue; fi
  echo "$line" >> "${calls}"
done
`,
);
chmodSync(join(bin, 'psql'), 0o755);

function run(env: NodeJS.ProcessEnv) {
  const r = spawnSync('bash', [scriptPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DATABASE_URL: 'postgresql://stub/db',
      MIGRATOR_DATABASE_URL: '',
      BOOTSTRAP_DATABASE_URL: '',
      APPLY_SEEDS: '0',
      APPLY_STRICT_FKS: '1',
      ...env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('apply-sql.sh production seed guard (PRC-L380)', () => {
  it('APPLY_SEEDS=1 ENVIRONMENT=production exits 2', () => {
    const r = run({ APPLY_SEEDS: '1', ENVIRONMENT: 'production' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/APPLY_SEEDS=1 refused/);
  });

  it('APPLY_SEEDS=1 NODE_ENV=production exits 2 even for --dry-run', () => {
    const r = spawnSync('bash', [scriptPath, '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, APPLY_SEEDS: '1', NODE_ENV: 'production' },
    });
    expect(r.status).toBe(2);
  });
});

describe('apply-sql.sh advisory lock (PRC-L380)', () => {
  it('fails fast with a clear message when another run holds the lock', () => {
    rmSync(calls, { force: true });
    const r = run({ STUB_LOCK: 'f', APPLY_SQL_LOCK_WAIT_SECONDS: '0' });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/another apply-sql run holds the migration advisory lock/);
    // Nothing (ledger bootstrap or file apply) ran after the refused lock.
    expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '').toBe('');
  });

  it('fails closed when the lock session gives no answer', () => {
    const r = run({ STUB_LOCK: 'ERROR: permission denied', APPLY_SQL_LOCK_WAIT_SECONDS: '0' });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/could not take the apply-sql advisory lock/);
  });

  it('proceeds past the lock when it is granted', () => {
    const r = run({ STUB_LOCK: 't', APPLY_SQL_LOCK_WAIT_SECONDS: '0' });
    expect(r.stdout).toMatch(/Holding migration advisory lock/);
    expect(r.stdout).toMatch(/Ensuring schema_migrations/);
  });
});

// PRC-L290 / PRC-L380: strict tenant FK files default ON unless NODE_ENV is
// development or test; an explicit APPLY_STRICT_FKS always wins. Observed
// through --dry-run, which lists strict-FK files it would skip.
describe('apply-sql.sh APPLY_STRICT_FKS default (PRC-L290, PRC-L380)', { timeout: 60_000 }, () => {
  const STRICT_SKIP = /strict FKs; set APPLY_STRICT_FKS=1/;
  function dryRun(env: Record<string, string | undefined>) {
    const base: NodeJS.ProcessEnv = { ...process.env };
    delete base.CI;
    delete base.NODE_ENV;
    delete base.APPLY_STRICT_FKS;
    delete base.BOOTSTRAP_DATABASE_URL;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete base[k];
      else base[k] = v;
    }
    const r = spawnSync('bash', [scriptPath, '--dry-run'], {
      encoding: 'utf8',
      env: base,
      input: '',
    });
    expect(r.status).toBe(0);
    return r.stdout;
  }
  it('NODE_ENV unset and CI unset → strict (no strict-FK file skipped)', () => {
    expect(dryRun({})).not.toMatch(STRICT_SKIP);
  });
  it('NODE_ENV=staging → strict', () => {
    expect(dryRun({ NODE_ENV: 'staging' })).not.toMatch(STRICT_SKIP);
  });
  it('NODE_ENV=development or test → not strict (local fixtures)', () => {
    expect(dryRun({ NODE_ENV: 'development' })).toMatch(STRICT_SKIP);
    expect(dryRun({ NODE_ENV: 'test' })).toMatch(STRICT_SKIP);
  });
  it('CI=true wins over NODE_ENV=test → strict', () => {
    expect(dryRun({ CI: 'true', NODE_ENV: 'test' })).not.toMatch(STRICT_SKIP);
  });
  it('explicit APPLY_STRICT_FKS wins either way', () => {
    expect(dryRun({ APPLY_STRICT_FKS: '0' })).toMatch(STRICT_SKIP);
    expect(dryRun({ APPLY_STRICT_FKS: '1', NODE_ENV: 'development' })).not.toMatch(STRICT_SKIP);
  });
});
