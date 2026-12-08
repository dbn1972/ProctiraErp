#!/usr/bin/env node
/**
 * PRC-M205: numbered schema migrations must not create tenants.
 *
 * Demo/fixture tenants belong in `NNNb_*_seed.sql` files (applied only with APPLY_SEEDS=1).
 * 021a / 071 / 082 / 085 predate this gate and are checksum-ledgered, so they stay on the
 * allowlist; 120_remove_demo_fk_tenant_without_seeds.sql removes their tenant again on
 * databases applied without seeds.
 *
 * D36 (owner decision 2026-11-30): the one exception is a content rule, not an
 * allowlist entry. A migration may insert the reserved platform audit tenant
 * (PLATFORM_AUDIT_TENANT_ID, `is_platform = true`) as a single-row VALUES
 * statement, because production needs that row and seeds never run there. Any
 * other tenant INSERT in the same file, a multi-row VALUES, an INSERT … SELECT,
 * or the reserved id without `is_platform = true` is still refused.
 *
 * Run: node tools/scripts/check-migration-tenant-inserts.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEGACY_ALLOWLIST = new Set([
  '021a_strict_fk_prerequisite_tenants.sql',
  '071_cross_domain_fk_constraints.sql',
  '082_repair_strict_tenant_fk_validate.sql',
  '085_cross_domain_fk_staff_ops.sql',
]);

/** D36 reserved platform audit tenant; same literal as @proctira/common PLATFORM_AUDIT_TENANT_ID. */
export const PLATFORM_AUDIT_TENANT_ID = 'ffffffff-ffff-4fff-bfff-00000000d036';
const SEED_FILE = /^[0-9]+b_.*_seed\.sql$/;
const MIGRATION_FILE = /^[0-9]+[a-z]?_.*\.sql$/;
const TENANT_INSERT = /\bINSERT\s+INTO\s+(?:public\.)?"?tenants"?\s*[(\s]/i;

/** Strip `--` line comments and block comments so prose never trips the gate. */
export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/**
 * Split `text` on `sep` at the top level only (outside single-quoted strings and
 * parentheses). Returns null when quotes or parentheses do not balance.
 */
function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      current += ch;
      if (ch === "'") {
        if (text[i + 1] === "'") {
          current += text[i + 1];
          i += 1;
        } else quoted = false;
      }
      continue;
    }
    if (ch === "'") quoted = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) return null;
    if (ch === sep && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  if (quoted || depth !== 0) return null;
  parts.push(current);
  return parts;
}

/**
 * D36: true only for a single-row `INSERT INTO tenants (cols…) VALUES (…)` whose
 * `id` is the reserved platform audit tenant literal and whose `is_platform`
 * value is `true` (optionally followed by `ON CONFLICT … DO NOTHING`).
 */
export function isReservedPlatformTenantInsert(statement) {
  const body = statement.replace(/\s+ON\s+CONFLICT\s*\(\s*id\s*\)\s*DO\s+NOTHING\s*$/i, '');
  const m = body.match(
    /^\s*INSERT\s+INTO\s+(?:public\.)?"?tenants"?\s*\(([^()]*)\)\s*VALUES\s*\(([\s\S]*)\)\s*$/i,
  );
  if (!m) return false;
  const columns = m[1].split(',').map((c) => c.trim().replace(/"/g, '').toLowerCase());
  const values = splitTopLevel(m[2], ',');
  if (!values || values.length !== columns.length) return false; // also rejects `), (` multi-row
  const value = (col) => {
    const idx = columns.indexOf(col);
    return idx === -1 ? null : values[idx].trim().toLowerCase();
  };
  const id = value('id')?.replace(/::uuid$/, '');
  return id === `'${PLATFORM_AUDIT_TENANT_ID}'` && value('is_platform') === 'true';
}

/** @returns {string[]} offending migration file names */
export function findTenantInserts(files, allowlist = LEGACY_ALLOWLIST) {
  const offenders = [];
  for (const { name, sql } of files) {
    if (!MIGRATION_FILE.test(name) || SEED_FILE.test(name) || allowlist.has(name)) continue;
    const stripped = stripSqlComments(sql);
    if (!TENANT_INSERT.test(stripped)) continue;
    const statements = splitTopLevel(stripped, ';');
    const tenantInserts = statements ? statements.filter((s) => TENANT_INSERT.test(s)) : null;
    if (!tenantInserts || !tenantInserts.every(isReservedPlatformTenantInsert)) {
      offenders.push(name);
    }
  }
  return offenders;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = join(root, 'db/sql');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
  const offenders = findTenantInserts(files);
  if (offenders.length > 0) {
    console.error(
      `PRC-M205: numbered migrations must not INSERT INTO tenants (move demo rows to a NNNb_*_seed.sql file):\n${offenders
        .map((f) => `  - db/sql/${f}`)
        .join('\n')}`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `PRC-M205: ${files.length} db/sql files scanned; no tenant inserts in schema migrations.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
