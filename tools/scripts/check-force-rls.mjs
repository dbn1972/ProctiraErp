#!/usr/bin/env node
/**
 * PRC-L351 — live catalog gate: every `public` table with row-level security
 * enabled must also FORCE it.
 *
 * ENABLE ROW LEVEL SECURITY alone does not apply policies to the table owner.
 * The migrator owns every table, so an un-FORCEd RLS table is readable and
 * writable across tenants by any session running as the owner (a Prisma-only
 * deploy, a maintenance psql session, a job misconfigured with the migrator
 * URL). db/sql/051_force_rls_invariant.sql FORCEs every RLS table on the
 * standard apply; this gate proves the applied catalog actually holds that
 * invariant, so a table added outside that path (Prisma-only migration,
 * hand-applied DDL) fails CI instead of shipping.
 *
 * Usage:
 *   node tools/scripts/check-force-rls.mjs --live [--require-live] [--database-url=<url>]
 * Env: MIGRATOR_DATABASE_URL or DATABASE_URL when --database-url is not given.
 * Without --require-live a missing URL is a skip note (exit 0), not a pass claim.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** RLS-enabled public tables that are not FORCEd (one name per row). */
export const FORCE_RLS_QUERY = `
SELECT c.relname
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND c.relrowsecurity
  AND NOT c.relforcerowsecurity
ORDER BY c.relname;
`.trim();

/** Count of RLS-enabled public tables (proves the query saw a migrated schema). */
export const RLS_COUNT_QUERY = `
SELECT count(*)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity;
`.trim();

/** @param {string} stdout psql -At output */
export function parseRows(stdout) {
  return String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * @param {{ unforced: string[], rlsTableCount: number }} catalog
 * @returns {{ ok: boolean, failures: string[], notes: string[] }}
 */
export function evaluateForceRls({ unforced, rlsTableCount }) {
  const failures = [];
  const notes = [];
  if (!Number.isInteger(rlsTableCount) || rlsTableCount < 1) {
    failures.push(
      'no RLS-enabled public tables found: the target is not a migrated Proctira schema (refusing a vacuous pass)',
    );
  }
  if (unforced.length > 0) {
    failures.push(
      `RLS enabled but not FORCEd (owner bypasses tenant policies): ${unforced.join(', ')} ` +
        '— add ALTER TABLE ... FORCE ROW LEVEL SECURITY (see db/sql/051_force_rls_invariant.sql)',
    );
  }
  if (failures.length === 0) {
    notes.push(`all ${rlsTableCount} RLS-enabled public tables FORCE row-level security`);
  }
  return { ok: failures.length === 0, failures, notes };
}

/** @param {string} databaseUrl @param {string} sql */
function psql(databaseUrl, sql) {
  const r = spawnSync('psql', [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(
      `psql failed (exit ${r.status}): ${(r.stderr || String(r.error ?? '')).trim()}`,
    );
  }
  return r.stdout;
}

export function parseArgs(argv) {
  const out = { live: false, requireLive: false, databaseUrl: '' };
  for (const arg of argv) {
    if (arg === '--live') out.live = true;
    else if (arg === '--require-live') out.requireLive = true;
    else if (arg.startsWith('--database-url='))
      out.databaseUrl = arg.slice('--database-url='.length);
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

export function main(argv = process.argv.slice(2), env = process.env, run = psql) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`check-force-rls: ${err.message}`);
    return 2;
  }
  if (!args.live) {
    console.error('check-force-rls: --live is required (this gate reads the applied catalog)');
    return 2;
  }
  const url = args.databaseUrl || env.MIGRATOR_DATABASE_URL || env.DATABASE_URL || '';
  if (!url) {
    if (args.requireLive) {
      console.error(
        'check-force-rls: FAIL — --require-live set but no MIGRATOR_DATABASE_URL/DATABASE_URL',
      );
      return 1;
    }
    console.log('check-force-rls: SKIPPED (no database URL; not a pass)');
    return 0;
  }
  let report;
  try {
    report = evaluateForceRls({
      unforced: parseRows(run(url, FORCE_RLS_QUERY)),
      rlsTableCount: Number(parseRows(run(url, RLS_COUNT_QUERY))[0]),
    });
  } catch (err) {
    console.error(`check-force-rls: FAIL — ${err.message}`);
    return 1;
  }
  if (!report.ok) {
    console.error('check-force-rls: FAIL (PRC-L351)');
    for (const f of report.failures) console.error(`  - ${f}`);
    return 1;
  }
  console.log(`check-force-rls: PASS — ${report.notes.join('; ')}`);
  return 0;
}

const isDirect =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  process.exit(main());
}
