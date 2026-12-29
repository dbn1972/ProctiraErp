#!/usr/bin/env node
/**
 * W1-DATA-17 — Migration lock/statement timeout + online DDL hazard gate (fail closed).
 *
 * Finding: migration DDL apply paths lacked session lock_timeout /
 * statement_timeout, so ACCESS EXCLUSIVE waits could queue behind app traffic
 * indefinitely. Online-safe rollout also requires documented patterns
 * (CONCURRENTLY, NOT VALID → VALIDATE, no table rewrites without a window).
 *
 * Residuals covered by this gate:
 *   - CI only checked wrappers, not DDL for long-lock ops.
 *   - Retry/resume after lock failure was unproven.
 *
 * This static gate requires:
 *   1. apply-sql.sh SETs lock_timeout + statement_timeout (via migration-timeouts.sh).
 *   2. prisma-migrate-deploy.sh injects the same timeouts for Prisma migrate.
 *   3. @proctira/database prisma:migrate:deploy invokes the wrapper (not bare prisma).
 *   4. Policy docs exist (timeouts audit + W1-DATA-17 audit pack + db/README).
 *   5. New migrations (after baseline cutover) pass expand/contract DDL hazard
 *      scan, or carry an approved maintenance-window waiver.
 *   6. Lock-contention recovery drill artifact + apply-sql recovery contract exist.
 *
 * Usage:
 *   node tools/scripts/check-migration-timeouts.mjs
 *   node tools/scripts/check-migration-timeouts.mjs --root=/path/to/repo
 *   node tools/scripts/check-migration-timeouts.mjs --json
 *
 * Exit 0 on pass; exit 1 on residual.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const APPLY_SQL_REL = 'tools/scripts/apply-sql.sh';
export const TIMEOUTS_LIB_REL = 'tools/scripts/migration-timeouts.sh';
export const PRISMA_WRAPPER_REL = 'tools/scripts/prisma-migrate-deploy.sh';
export const DATABASE_PKG_REL = 'packages/shared/database/package.json';
export const AUDIT_DOC_REL = 'docs/audits/DATA_W1_DATA_17_TIMEOUTS.md';
export const COMPLETE_AUDIT_REL = 'docs/audits/DATA_W1_DATA_17_COMPLETE.md';
export const DB_README_REL = 'db/README.md';
export const WAIVER_REL = 'tools/scripts/migration-ddl-hazard-waiver.json';
export const LOCK_DRILL_REL = 'tools/scripts/migration-lock-recovery-drill.mjs';
export const SQL_DIR_REL = 'db/sql';
export const PRISMA_MIGRATIONS_REL = 'packages/shared/database/prisma/migrations';

/** @typedef {'blocking_index'|'validating_constraint'|'blocking_unique_or_pk'|'set_not_null'|'column_type_rewrite'|'validate_under_force_rls'|'scan_under_force_lift'} HazardKind */

/**
 * @param {string} root
 */
export function defaultPaths(root) {
  return {
    applySql: join(root, APPLY_SQL_REL),
    timeoutsLib: join(root, TIMEOUTS_LIB_REL),
    prismaWrapper: join(root, PRISMA_WRAPPER_REL),
    databasePkg: join(root, DATABASE_PKG_REL),
    auditDoc: join(root, AUDIT_DOC_REL),
    completeAudit: join(root, COMPLETE_AUDIT_REL),
    dbReadme: join(root, DB_README_REL),
    waiver: join(root, WAIVER_REL),
    lockDrill: join(root, LOCK_DRILL_REL),
    sqlDir: join(root, SQL_DIR_REL),
    prismaMigrations: join(root, PRISMA_MIGRATIONS_REL),
  };
}

/**
 * @param {string} path
 */
function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/**
 * Shared timeout library contract.
 * @param {string} text
 */
export function timeoutsLibContract(text) {
  const issues = [];
  if (!text) {
    issues.push('migration-timeouts.sh missing');
    return issues;
  }
  if (!/MIGRATION_LOCK_TIMEOUT/.test(text)) {
    issues.push('migration-timeouts.sh must define MIGRATION_LOCK_TIMEOUT');
  }
  if (!/MIGRATION_STATEMENT_TIMEOUT/.test(text)) {
    issues.push('migration-timeouts.sh must define MIGRATION_STATEMENT_TIMEOUT');
  }
  if (!/APPLY_SQL_LOCK_TIMEOUT/.test(text) || !/APPLY_SQL_STATEMENT_TIMEOUT/.test(text)) {
    issues.push('migration-timeouts.sh must expose APPLY_SQL_* timeout aliases');
  }
  if (!/inject_migration_timeout_url/.test(text)) {
    issues.push('migration-timeouts.sh must provide inject_migration_timeout_url');
  }
  if (!/export_migration_timeout_pgoptions/.test(text)) {
    issues.push('migration-timeouts.sh must provide export_migration_timeout_pgoptions');
  }
  return issues;
}

/**
 * apply-sql.sh must source the lib and SET both timeouts on every session.
 * @param {string} text
 */
export function applySqlTimeoutContract(text) {
  const issues = [];
  if (!text) {
    issues.push('apply-sql.sh missing');
    return issues;
  }
  if (!/W1-DATA-17/.test(text)) {
    issues.push('apply-sql.sh must reference W1-DATA-17');
  }
  if (!/migration-timeouts\.sh/.test(text)) {
    issues.push('apply-sql.sh must source migration-timeouts.sh');
  }
  if (!/SET lock_timeout TO/.test(text)) {
    issues.push('apply-sql.sh must SET lock_timeout on psql sessions');
  }
  if (!/SET statement_timeout TO/.test(text)) {
    issues.push('apply-sql.sh must SET statement_timeout on psql sessions');
  }
  if (!/APPLY_SQL_LOCK_TIMEOUT/.test(text) || !/APPLY_SQL_STATEMENT_TIMEOUT/.test(text)) {
    issues.push('apply-sql.sh must honor APPLY_SQL_LOCK_TIMEOUT / APPLY_SQL_STATEMENT_TIMEOUT');
  }
  return issues;
}

/**
 * apply-sql must document lock-failure resume (ledger-safe re-run).
 * @param {string} text
 */
export function applySqlLockRecoveryContract(text) {
  const issues = [];
  if (!text) {
    issues.push('apply-sql.sh missing (lock recovery contract)');
    return issues;
  }
  if (!/lock_timeout|lock_not_available|W1-DATA-17.*recover|recover.*lock/i.test(text)) {
    issues.push('apply-sql.sh must document lock_timeout / lock_not_available recovery guidance');
  }
  if (!/--single-transaction/.test(text)) {
    issues.push(
      'apply-sql.sh must use per-file --single-transaction so lock failure does not ledger-write',
    );
  }
  if (!/schema_migrations/.test(text)) {
    issues.push('apply-sql.sh must record schema_migrations only after successful apply');
  }
  return issues;
}

/**
 * Prisma wrapper must inject timeouts before migrate deploy.
 * @param {string} text
 */
export function prismaWrapperContract(text) {
  const issues = [];
  if (!text) {
    issues.push('prisma-migrate-deploy.sh missing');
    return issues;
  }
  if (!/W1-DATA-17/.test(text)) {
    issues.push('prisma-migrate-deploy.sh must reference W1-DATA-17');
  }
  if (!/migration-timeouts\.sh/.test(text)) {
    issues.push('prisma-migrate-deploy.sh must source migration-timeouts.sh');
  }
  if (!/inject_migration_timeout_url/.test(text)) {
    issues.push('prisma-migrate-deploy.sh must inject URL options for Prisma');
  }
  if (!/migrate deploy/.test(text)) {
    issues.push('prisma-migrate-deploy.sh must run prisma migrate deploy');
  }
  return issues;
}

/**
 * package.json must not call bare `prisma migrate deploy`.
 * @param {string} pkgJsonText
 */
export function databasePackageMigrateContract(pkgJsonText) {
  const issues = [];
  if (!pkgJsonText) {
    issues.push('packages/shared/database/package.json missing');
    return issues;
  }
  /** @type {{ scripts?: Record<string, string> }} */
  let pkg;
  try {
    pkg = JSON.parse(pkgJsonText);
  } catch {
    issues.push('packages/shared/database/package.json is not valid JSON');
    return issues;
  }
  const script = pkg.scripts?.['prisma:migrate:deploy'] ?? '';
  if (!script) {
    issues.push('prisma:migrate:deploy script missing');
    return issues;
  }
  if (!/prisma-migrate-deploy\.sh/.test(script)) {
    issues.push(
      'prisma:migrate:deploy must invoke tools/scripts/prisma-migrate-deploy.sh (not bare prisma)',
    );
  }
  if (/^prisma\s+migrate\s+deploy\b/.test(script.trim())) {
    issues.push('prisma:migrate:deploy must not be bare `prisma migrate deploy`');
  }
  return issues;
}

/**
 * Policy docs must name timeouts, online-safe patterns, and residual posture.
 * @param {string} auditText
 * @param {string} readmeText
 * @param {string} [completeText]
 */
export function policyDocContract(auditText, readmeText, completeText = '') {
  const issues = [];
  if (!auditText) {
    issues.push(`${AUDIT_DOC_REL} missing`);
  } else {
    if (!/lock_timeout/i.test(auditText) || !/statement_timeout/i.test(auditText)) {
      issues.push('audit doc must document lock_timeout and statement_timeout');
    }
    if (!/CONCURRENTLY/i.test(auditText) || !/NOT VALID/i.test(auditText)) {
      issues.push('audit doc must document online-safe DDL patterns (CONCURRENTLY, NOT VALID)');
    }
  }
  if (!completeText) {
    issues.push(`${COMPLETE_AUDIT_REL} missing`);
  } else {
    if (!/COMPLETE|PARTIAL/i.test(completeText)) {
      issues.push('COMPLETE audit must state PARTIAL→COMPLETE closure');
    }
    if (!/hazard|expand.?contract|maintenance.?window/i.test(completeText)) {
      issues.push('COMPLETE audit must document DDL hazard / expand-contract / waiver posture');
    }
    if (!/lock.?contention|recovery.?drill|resume/i.test(completeText)) {
      issues.push('COMPLETE audit must document lock-contention recovery drill');
    }
  }
  if (!readmeText) {
    issues.push(`${DB_README_REL} missing`);
  } else if (!/W1-DATA-17/.test(readmeText)) {
    issues.push('db/README.md must document W1-DATA-17 migration timeouts');
  } else if (
    !/lock_timeout/i.test(readmeText) ||
    !/online-safe|online safe|CONCURRENTLY/i.test(readmeText)
  ) {
    issues.push('db/README.md W1-DATA-17 section must cover timeouts and online-safe patterns');
  } else if (!/DDL hazard|hazard waiver|expand.?contract/i.test(readmeText)) {
    issues.push('db/README.md W1-DATA-17 section must cover DDL hazard gate / waiver');
  }
  return issues;
}

/**
 * Lock recovery drill artifact must exist and mention ledger resume.
 * @param {string} text
 */
export function lockRecoveryDrillContract(text) {
  const issues = [];
  if (!text) {
    issues.push(`${LOCK_DRILL_REL} missing`);
    return issues;
  }
  if (!/W1-DATA-17/.test(text)) {
    issues.push('lock recovery drill must reference W1-DATA-17');
  }
  if (!/ACCESS EXCLUSIVE|lock_timeout|lock_not_available/i.test(text)) {
    issues.push('lock recovery drill must contend with ACCESS EXCLUSIVE / lock_timeout');
  }
  if (!/schema_migrations/.test(text)) {
    issues.push('lock recovery drill must assert schema_migrations resume safety');
  }
  if (!/runLockRecoveryDrill|resume/i.test(text)) {
    issues.push('lock recovery drill must export/run a resume path after unlock');
  }
  return issues;
}

/**
 * Strip SQL line/block comments for hazard scanning.
 * @param {string} sql
 */
export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/**
 * Tables created in this file (empty/new → blocking indexes/constraints OK).
 * @param {string} sql
 * @returns {Set<string>}
 */
export function extractCreatedTables(sql) {
  const cleaned = stripSqlComments(sql);
  const tables = new Set();
  const re =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    tables.add(m[1].toLowerCase());
  }
  return tables;
}

/**
 * @param {string} sql
 * @returns {{ kind: HazardKind, detail: string, table?: string }[]}
 */
export function findDdlHazards(sql) {
  const cleaned = stripSqlComments(sql);
  const created = extractCreatedTables(cleaned);
  /** @type {{ kind: HazardKind, detail: string, table?: string }[]} */
  const hazards = [];

  // CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON [ONLY] table — without CONCURRENTLY
  const indexRe =
    /CREATE\s+(UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)(?:IF\s+NOT\s+EXISTS\s+)?(?:"?[\w]+"?\s+)?ON\s+(?:ONLY\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
  let m;
  while ((m = indexRe.exec(cleaned)) !== null) {
    const table = m[2].toLowerCase();
    if (created.has(table)) continue;
    hazards.push({
      kind: 'blocking_index',
      table,
      detail: `CREATE INDEX without CONCURRENTLY on existing table "${table}" (use CONCURRENTLY outside a transaction, or waive for a maintenance window)`,
    });
  }

  // ALTER TABLE … ADD CONSTRAINT … without NOT VALID (FK / CHECK)
  const addConstraintRe =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+ADD\s+CONSTRAINT\s+"?[a-zA-Z_][a-zA-Z0-9_]*"?\s+([\s\S]*?)(?=;)/gi;
  while ((m = addConstraintRe.exec(cleaned)) !== null) {
    const table = m[1].toLowerCase();
    const body = m[2];
    if (created.has(table)) continue;
    const isFkOrCheck = /\bFOREIGN\s+KEY\b|\bCHECK\s*\(/i.test(body);
    const isUniqueOrPk = /\bUNIQUE\b|\bPRIMARY\s+KEY\b|\bEXCLUDE\b/i.test(body);
    const hasNotValid = /\bNOT\s+VALID\b/i.test(body);
    if (isFkOrCheck && !hasNotValid) {
      hazards.push({
        kind: 'validating_constraint',
        table,
        detail: `ADD CONSTRAINT FK/CHECK on "${table}" without NOT VALID (prefer NOT VALID then VALIDATE CONSTRAINT)`,
      });
    } else if (isUniqueOrPk) {
      hazards.push({
        kind: 'blocking_unique_or_pk',
        table,
        detail: `ADD CONSTRAINT UNIQUE/PK/EXCLUDE on existing table "${table}" (requires maintenance window or new-table-only)`,
      });
    }
  }

  // ALTER TABLE … SET NOT NULL
  const notNullRe =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?[\s\S]*?\bALTER\s+COLUMN\s+"?[a-zA-Z_][a-zA-Z0-9_]*"?\s+SET\s+NOT\s+NULL\b/gi;
  while ((m = notNullRe.exec(cleaned)) !== null) {
    const table = m[1].toLowerCase();
    if (created.has(table)) continue;
    hazards.push({
      kind: 'set_not_null',
      table,
      detail: `SET NOT NULL on existing table "${table}" (expand: backfill then separate not-null; or maintenance-window waiver)`,
    });
  }

  // ALTER TABLE … VALIDATE CONSTRAINT without lifting FORCE ROW LEVEL SECURITY.
  //
  // FORCE ROW LEVEL SECURITY applies the tenant policy to the table owner, and
  // Postgres runs the constraint validation scan under it. A migration session has
  // no app.tenant_id bound, so the policy denies, the scan sees zero rows, and
  // VALIDATE CONSTRAINT reports success without comparing anything — leaving
  // convalidated = true over data it never read.
  //
  // Demonstrated while fixing 098: one planted orphan row in staff_assignments and
  // VALIDATE returned success. The constraint is then trusted by the planner and
  // violated by the data, which is worse than having no constraint.
  //
  // 051_force_rls_invariant.sql FORCEs RLS on every RLS-enabled public table via a
  // catch-all loop, so essentially any tenant-owned table is affected. The file
  // therefore has to lift FORCE for the scan and restore it — the pattern 096, 098
  // and 100 use, inside one transaction so a failure cannot leave a table unforced.
  //
  // Static check, so it cannot know a table's runtime RLS posture. It asserts the
  // safe shape instead: a file that validates must also lift. A file validating only
  // non-RLS tables is a legitimate waiver, not a reason to weaken the rule.
  // Deliberately matched on the file, not per named table. An earlier version of
  // this rule required a literal `ALTER TABLE <name> VALIDATE CONSTRAINT` and so
  // missed every dynamic form — 082 and 086 use `ALTER TABLE %s VALIDATE CONSTRAINT`
  // through format(), and 093 and 097 build it inside EXECUTE. 093 is the file whose
  // target tables were *confirmed* relforcerowsecurity = true, so the precise rule
  // would have passed the one case known to be unsafe. Detecting the statement in any
  // form and requiring the safe shape is the weaker signal but the stronger gate.
  const validatesConstraint = /\bVALIDATE\s+CONSTRAINT\b/i.test(cleaned);
  const liftsForce = /\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(cleaned);
  // A bare "FORCE ROW LEVEL SECURITY" that is not the "NO FORCE" form is a restore.
  const restoresForce = /(^|[^O]\s|\bTABLE\s+\S+\s+)FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(
    cleaned.replace(/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi, ''),
  );
  if (validatesConstraint && !(liftsForce && restoresForce)) {
    const named =
      /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+VALIDATE\s+CONSTRAINT\b/i.exec(
        cleaned,
      );
    const table = named ? named[1].toLowerCase() : '(dynamic)';
    hazards.push({
      kind: 'validate_under_force_rls',
      table,
      detail: liftsForce
        ? `VALIDATE CONSTRAINT lifts FORCE ROW LEVEL SECURITY but never restores it (restore in the same transaction so a failure cannot leave the table unforced)`
        : `VALIDATE CONSTRAINT without lifting FORCE ROW LEVEL SECURITY (the scan runs under the tenant policy, sees zero rows, and validates nothing — see db/sql/100 for the pattern)`,
    });
  }

  // Shorthand: ALTER TABLE t ALTER COLUMN c SET NOT NULL (single statement forms already covered)
  // Also catch: ALTER TABLE t ALTER c TYPE …
  const typeRe =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?[\s\S]*?\bALTER\s+(?:COLUMN\s+)?(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+TYPE\b/gi;
  while ((m = typeRe.exec(cleaned)) !== null) {
    const table = m[1].toLowerCase();
    if (created.has(table)) continue;
    hazards.push({
      kind: 'column_type_rewrite',
      table,
      detail: `ALTER COLUMN TYPE on existing table "${table}" (table rewrite — needs maintenance window waiver)`,
    });
  }

  return hazards;
}

/**
 * PRT-T03-1 (prod-readiness T3, 2026-12-18): `ALTER TABLE … NO FORCE ROW LEVEL
 * SECURITY` takes ACCESS EXCLUSIVE and holds it until COMMIT, so every app read of
 * the table waits for whatever runs while FORCE is lifted. 369 lifted FORCE around a
 * self-join preflight and blocked reads of section_meetings / sections for 43.6 s at
 * 2 × 25,000 students. Lifting is required only around VALIDATE CONSTRAINT (see
 * validate_under_force_rls). Preflight counts and backfill reads go under
 * set_config('app.platform_admin', '1', true) (263 / 370) or with app.tenant_id
 * bound, which take ACCESS SHARE only; a table whose policy admits neither needs a
 * maintenance-window waiver.
 *
 * Files at or before this name are grandfathered (369 is checksum-locked and
 * applied; 377 and 380-383 use the same shape). The waiver baseline is unchanged.
 */
export const FORCE_LIFT_SCAN_BASELINE = '383_workflow_instance_one_active_uidx.sql';

const FORCE_LIFT_RE = /\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi;
const FORCE_RESTORE_RE = /(?<!\bNO\s+)\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi;
// Relation read in a FROM / JOIN clause. `%I` / `%s` are format() placeholders
// (dynamic table names, the 367 shape). A "(" after the name is a function call.
const RELATION_READ_RE =
  /\b(DISTINCT\s+|DELETE\s+)?(?:FROM|JOIN)\s+(?:ONLY\s+)?(?:("?[a-zA-Z_][a-zA-Z0-9_]*"?)\.)?(%[IsL]|"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)(?![a-zA-Z0-9_])(?!\s*[.(])/gi;
const CTE_NAME_RE = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s+AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/gi;
const CATALOG_SCHEMAS = new Set(['pg_catalog', 'information_schema']);

/**
 * Reads of non-catalog relations between a FORCE RLS lift and the next restore
 * (or the end of the file when the lift is never restored).
 * @param {string} sql
 * @returns {{ kind: HazardKind, detail: string, table?: string }[]}
 */
export function findForceLiftScans(sql) {
  const cleaned = stripSqlComments(sql);
  const restores = [...cleaned.matchAll(FORCE_RESTORE_RE)].map((m) => m.index);
  const cteNames = new Set([...cleaned.matchAll(CTE_NAME_RE)].map((m) => m[1].toLowerCase()));
  /** @type {Set<string>} */
  const read = new Set();
  for (const lift of cleaned.matchAll(FORCE_LIFT_RE)) {
    const start = lift.index + lift[0].length;
    const end = restores.find((r) => r > start) ?? cleaned.length;
    for (const m of cleaned.slice(start, end).matchAll(RELATION_READ_RE)) {
      if (m[1]) continue; // IS DISTINCT FROM; DELETE FROM is a write
      const schema = m[2]?.replace(/"/g, '').toLowerCase();
      const name = m[3].replace(/"/g, '').toLowerCase();
      if (schema && CATALOG_SCHEMAS.has(schema)) continue;
      if (name.startsWith('pg_') || name === 'lateral' || cteNames.has(name)) continue;
      read.add(name.startsWith('%') ? '(dynamic)' : name);
    }
  }
  if (!read.size) return [];
  const tables = [...read].sort();
  return [
    {
      kind: 'scan_under_force_lift',
      table: tables[0],
      detail:
        `reads ${tables.join(', ')} while FORCE ROW LEVEL SECURITY is lifted (the lift holds ACCESS EXCLUSIVE ` +
        'until COMMIT and blocks app reads for the whole scan; read under ' +
        "set_config('app.platform_admin', '1', true) or app.tenant_id and lift FORCE only around VALIDATE CONSTRAINT, " +
        'or waive for a maintenance window)',
    },
  ];
}

/**
 * @param {string} waiverPath
 * @returns {{
 *   baseline: { dbSqlMaxFilename: string, prismaMigrationMaxDir: string, reason?: string },
 *   waivers: { path: string, hazards: string[], reason: string, maintenanceWindow: string, approvedBy?: string, expires?: string }[]
 * }}
 */
export function loadDdlHazardWaiver(waiverPath) {
  if (!existsSync(waiverPath)) {
    throw new Error(`missing DDL hazard waiver at ${waiverPath}`);
  }
  const raw = JSON.parse(readFileSync(waiverPath, 'utf8'));
  const baseline = raw?.baseline ?? {};
  const dbSqlMaxFilename = String(baseline.dbSqlMaxFilename ?? '').trim();
  const prismaMigrationMaxDir = String(baseline.prismaMigrationMaxDir ?? '').trim();
  if (!dbSqlMaxFilename) throw new Error('waiver baseline.dbSqlMaxFilename required');
  if (!prismaMigrationMaxDir) throw new Error('waiver baseline.prismaMigrationMaxDir required');

  const waivers = Array.isArray(raw?.waivers) ? raw.waivers : [];
  /** @type {{ path: string, hazards: string[], reason: string, maintenanceWindow: string, approvedBy?: string, expires?: string, remediatedBy?: string }[]} */
  const out = [];
  for (const entry of waivers) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('waiver entries must be objects');
    }
    const path = String(entry.path ?? '')
      .trim()
      .replace(/\\/g, '/');
    const reason = String(entry.reason ?? '').trim();
    const maintenanceWindow = String(entry.maintenanceWindow ?? '').trim();
    const hazards = Array.isArray(entry.hazards) ? entry.hazards.map((h) => String(h)) : [];
    if (!path) throw new Error('waiver entry missing path');
    if (!reason) throw new Error(`waiver entry for ${path} missing reason`);
    if (!maintenanceWindow) {
      throw new Error(`waiver entry for ${path} missing maintenanceWindow`);
    }
    if (!hazards.length) throw new Error(`waiver entry for ${path} missing hazards[]`);
    out.push({
      path,
      hazards,
      reason,
      maintenanceWindow,
      approvedBy: entry.approvedBy ? String(entry.approvedBy) : undefined,
      expires: entry.expires ? String(entry.expires) : undefined,
      remediatedBy: entry.remediatedBy
        ? String(entry.remediatedBy).trim().replace(/\\/g, '/')
        : undefined,
    });
  }
  return {
    baseline: {
      dbSqlMaxFilename,
      prismaMigrationMaxDir,
      reason: baseline.reason ? String(baseline.reason) : undefined,
    },
    waivers: out,
  };
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listNumberedSql(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^[0-9].*\.sql$/i.test(name))
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * @param {string} dir
 * @returns {{ dirName: string, sqlPath: string }[]}
 */
function listPrismaMigrationSql(dir) {
  if (!existsSync(dir)) return [];
  /** @type {{ dirName: string, sqlPath: string }[]} */
  const out = [];
  for (const name of readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const abs = join(dir, name);
    if (!statSync(abs).isDirectory()) continue;
    const sqlPath = join(abs, 'migration.sql');
    if (existsSync(sqlPath)) out.push({ dirName: name, sqlPath });
  }
  return out;
}

/**
 * LC_ALL=C string compare — true when candidate is at or before baseline max.
 * @param {string} candidate
 * @param {string} maxInclusive
 */
export function isAtOrBeforeBaseline(candidate, maxInclusive) {
  return candidate <= maxInclusive;
}

/**
 * PRC-M433: a `validate_under_force_rls` waiver must not live forever. Each one
 * needs either `remediatedBy` — an existing db/sql file that lifts FORCE ROW
 * LEVEL SECURITY and restores it — or an `expires` date that is still in the
 * future (a dated maintenance-window rescan).
 *
 * @param {string} root
 * @param {ReturnType<typeof loadDdlHazardWaiver>['waivers']} waivers
 * @param {Date} now
 * @returns {string[]}
 */
export function forceRlsWaiverRemediationIssues(root, waivers, now) {
  /** @type {string[]} */
  const issues = [];
  for (const w of waivers) {
    if (!w.hazards.includes('validate_under_force_rls')) continue;
    if (w.remediatedBy) {
      const abs = join(root, w.remediatedBy);
      if (!/^db\/sql\/[0-9][^/]*\.sql$/.test(w.remediatedBy) || !existsSync(abs)) {
        issues.push(
          `${w.path}: validate_under_force_rls waiver remediatedBy ${w.remediatedBy} is not an existing db/sql file`,
        );
        continue;
      }
      const text = stripSqlComments(readFileSync(abs, 'utf8'));
      if (!liftsAndRestoresForceRls(text)) {
        issues.push(
          `${w.path}: validate_under_force_rls waiver remediatedBy ${w.remediatedBy} does not lift ` +
            'and restore FORCE ROW LEVEL SECURITY',
        );
      }
      continue;
    }
    if (w.expires) {
      const exp = new Date(w.expires);
      if (Number.isNaN(exp.getTime())) {
        issues.push(
          `${w.path}: validate_under_force_rls waiver expires "${w.expires}" is not a date`,
        );
      } else if (exp.getTime() < now.getTime()) {
        issues.push(
          `${w.path}: validate_under_force_rls waiver expired ${w.expires} — rescan with FORCE lifted ` +
            'or set remediatedBy',
        );
      }
      continue;
    }
    issues.push(
      `${w.path}: validate_under_force_rls waiver needs remediatedBy (db/sql file that lifts and ` +
        'restores FORCE ROW LEVEL SECURITY) or a future expires date',
    );
  }
  return issues;
}

/**
 * True when SQL (comments stripped) both lifts FORCE (NO FORCE ROW LEVEL
 * SECURITY) and restores it (FORCE ROW LEVEL SECURITY without NO).
 * @param {string} sql
 */
function liftsAndRestoresForceRls(sql) {
  const lifts = /\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(sql);
  const restores = /\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(
    sql.replace(/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/gi, ''),
  );
  return lifts && restores;
}

/**
 * @param {string} root
 * @param {ReturnType<typeof defaultPaths>} [paths]
 * @param {ReturnType<typeof loadDdlHazardWaiver>} [waiver]
 * @param {Date} [now]
 */
export function evaluateDdlHazards(root, paths = defaultPaths(root), waiver, now = new Date()) {
  /** @type {string[]} */
  const issues = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {{ path: string, kind: HazardKind, detail: string }[]} */
  const findings = [];

  let loaded = waiver;
  if (!loaded) {
    try {
      loaded = loadDdlHazardWaiver(paths.waiver);
    } catch (err) {
      return {
        ok: false,
        issues: [err instanceof Error ? err.message : String(err)],
        notes: [],
        findings: [],
        scannedFileCount: 0,
        enforcedFileCount: 0,
      };
    }
  }

  const waiverByPath = new Map(loaded.waivers.map((w) => [w.path, w]));

  issues.push(...forceRlsWaiverRemediationIssues(root, loaded.waivers, now));

  /** @type {{ rel: string, abs: string, track: 'db_sql'|'prisma', name: string }[]} */
  const candidates = [];

  for (const name of listNumberedSql(paths.sqlDir)) {
    if (isAtOrBeforeBaseline(name, loaded.baseline.dbSqlMaxFilename)) continue;
    candidates.push({
      rel: `${SQL_DIR_REL}/${name}`,
      abs: join(paths.sqlDir, name),
      track: 'db_sql',
      name,
    });
  }

  for (const { dirName, sqlPath } of listPrismaMigrationSql(paths.prismaMigrations)) {
    if (isAtOrBeforeBaseline(dirName, loaded.baseline.prismaMigrationMaxDir)) continue;
    candidates.push({
      rel: relative(root, sqlPath).replace(/\\/g, '/'),
      abs: sqlPath,
      track: 'prisma',
      name: dirName,
    });
  }

  for (const file of candidates) {
    const sql = readFileSync(file.abs, 'utf8');
    const hazards = findDdlHazards(sql);
    if (file.track === 'db_sql' && !isAtOrBeforeBaseline(file.name, FORCE_LIFT_SCAN_BASELINE)) {
      hazards.push(...findForceLiftScans(sql));
    }
    if (!hazards.length) continue;

    const waiverEntry = waiverByPath.get(file.rel);
    for (const h of hazards) {
      findings.push({ path: file.rel, kind: h.kind, detail: h.detail });
      if (waiverEntry) {
        if (waiverEntry.expires) {
          const exp = new Date(waiverEntry.expires);
          if (!Number.isNaN(exp.getTime()) && exp.getTime() < now.getTime()) {
            issues.push(
              `${file.rel}: waived hazard ${h.kind} but waiver expired ${waiverEntry.expires} — ${h.detail}`,
            );
            continue;
          }
        }
        if (!waiverEntry.hazards.includes(h.kind) && !waiverEntry.hazards.includes('*')) {
          issues.push(
            `${file.rel}: hazard ${h.kind} not covered by waiver hazards[] — ${h.detail}`,
          );
          continue;
        }
        notes.push(
          `waived ${h.kind} in ${file.rel} (window ${waiverEntry.maintenanceWindow}): ${waiverEntry.reason}`,
        );
        continue;
      }
      issues.push(`${file.rel}: ${h.detail}`);
    }
  }

  // Stale waiver paths (no longer present / no longer after baseline) are notes only.
  for (const w of loaded.waivers) {
    const abs = join(root, w.path);
    if (!existsSync(abs)) {
      notes.push(`waiver path missing on disk (stale?): ${w.path}`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    notes,
    findings,
    scannedFileCount:
      listNumberedSql(paths.sqlDir).length + listPrismaMigrationSql(paths.prismaMigrations).length,
    enforcedFileCount: candidates.length,
  };
}

/**
 * Prod-readiness c3 (PRC-M258): expand -> deploy -> contract. A destructive
 * "contract" statement may ship only after the release that stopped using the
 * old shape is live everywhere (docs/operations/migration-deploy-procedure.md),
 * otherwise the still-serving N-1 pods break during the rolling upgrade.
 * Every numbered db/sql file after this baseline that drops or renames a table
 * or column, or changes a column type, on a table it did not create must carry
 *   -- proctira:contract-phase released-in=<sha-or-tag>
 * naming the release whose code no longer reads the old shape.
 */
export const CONTRACT_PHASE_BASELINE = '331_fee_reconciliation_uidx.sql';
export const CONTRACT_PHASE_MARKER_RE =
  /^--\s*proctira:contract-phase\s+released-in=([0-9a-f]{7,40}|v?\d[\w.-]*)\s*$/m;

/**
 * Contract-phase statements on tables the file does not create.
 * @param {string} sql
 * @returns {{ kind: string, table: string }[]}
 */
export function findContractPhaseStatements(sql) {
  const cleaned = stripSqlComments(sql);
  const created = extractCreatedTables(cleaned);
  const table = String.raw`(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?`;
  const rules = [
    ['drop_column', new RegExp(String.raw`ALTER\s+TABLE\s+${table}[^;]*?\bDROP\s+COLUMN\b`, 'gi')],
    ['drop_table', new RegExp(String.raw`\bDROP\s+TABLE\s+${table}`, 'gi')],
    [
      'rename_column',
      new RegExp(String.raw`ALTER\s+TABLE\s+${table}[^;]*?\bRENAME\s+COLUMN\b`, 'gi'),
    ],
    ['rename_table', new RegExp(String.raw`ALTER\s+TABLE\s+${table}\s+RENAME\s+TO\b`, 'gi')],
    [
      'alter_column_type',
      new RegExp(
        String.raw`ALTER\s+TABLE\s+${table}[^;]*?\bALTER\s+(?:COLUMN\s+)?"?[a-zA-Z_][a-zA-Z0-9_]*"?\s+(?:SET\s+DATA\s+)?TYPE\b`,
        'gi',
      ),
    ],
  ];
  const out = [];
  for (const [kind, re] of rules) {
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const name = m[1].toLowerCase();
      if (!created.has(name)) out.push({ kind, table: name });
    }
  }
  return out;
}

/**
 * @param {string} sqlDir absolute db/sql directory
 * @param {string} [baseline] files at or before this name are exempt
 * @returns {string[]} issues
 */
export function contractPhaseIssues(sqlDir, baseline = CONTRACT_PHASE_BASELINE) {
  const issues = [];
  for (const name of listNumberedSql(sqlDir)) {
    if (isAtOrBeforeBaseline(name, baseline)) continue;
    const sql = readFileSync(join(sqlDir, name), 'utf8');
    const found = findContractPhaseStatements(sql);
    if (found.length === 0 || CONTRACT_PHASE_MARKER_RE.test(sql)) continue;
    const kinds = [...new Set(found.map((f) => `${f.kind} on "${f.table}"`))].join(', ');
    issues.push(
      `${SQL_DIR_REL}/${name}: contract-phase change (${kinds}) without "-- proctira:contract-phase released-in=<sha-or-tag>" ` +
        '(expand -> deploy -> contract; docs/operations/migration-deploy-procedure.md)',
    );
  }
  return issues;
}

/**
 * Fail closed when package.json declares the same scripts key twice.
 * JSON.parse silently keeps the last value, which dropped the lock-recovery
 * drill from check:migration-timeouts:test on main @ 29fcc1be (W1-DATA-17).
 *
 * @param {string} packageJsonText
 * @returns {string[]}
 */
export function packageJsonDuplicateScriptKeys(packageJsonText) {
  if (!packageJsonText) return ['package.json missing'];
  const scriptsMatch = packageJsonText.match(/"scripts"\s*:\s*\{([\s\S]*?)\n  \}/);
  if (!scriptsMatch) return ['package.json scripts block missing'];
  const keys = [...scriptsMatch[1].matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  /** @type {string[]} */
  const issues = [];
  for (const [key, count] of counts) {
    if (count > 1) {
      issues.push(
        `package.json scripts key "${key}" declared ${count} times — JSON keeps only the last value`,
      );
    }
  }
  // W1-DATA-17: the retained test script must include both suites.
  const testLine = [
    ...scriptsMatch[1].matchAll(/"check:migration-timeouts:test"\s*:\s*"([^"]*)"/g),
  ].pop();
  if (!testLine) {
    issues.push('package.json missing check:migration-timeouts:test');
  } else {
    const value = testLine[1];
    if (!/check-migration-timeouts\.test\.mjs/.test(value)) {
      issues.push('check:migration-timeouts:test must run check-migration-timeouts.test.mjs');
    }
    if (!/migration-lock-recovery-drill\.test\.mjs/.test(value)) {
      issues.push(
        'check:migration-timeouts:test must run migration-lock-recovery-drill.test.mjs (duplicate key previously dropped it)',
      );
    }
  }
  return issues;
}

/**
 * @param {string} root
 * @param {ReturnType<typeof defaultPaths>} [paths]
 */
export function evaluateMigrationTimeouts(root, paths = defaultPaths(root)) {
  /** @type {string[]} */
  const issues = [];
  issues.push(...timeoutsLibContract(readText(paths.timeoutsLib)));
  issues.push(...applySqlTimeoutContract(readText(paths.applySql)));
  issues.push(...applySqlLockRecoveryContract(readText(paths.applySql)));
  issues.push(...prismaWrapperContract(readText(paths.prismaWrapper)));
  issues.push(...databasePackageMigrateContract(readText(paths.databasePkg)));
  issues.push(
    ...policyDocContract(
      readText(paths.auditDoc),
      readText(paths.dbReadme),
      readText(paths.completeAudit),
    ),
  );
  issues.push(...lockRecoveryDrillContract(readText(paths.lockDrill)));
  issues.push(...packageJsonDuplicateScriptKeys(readText(join(root, 'package.json'))));

  const ddl = evaluateDdlHazards(root, paths);
  issues.push(...ddl.issues);
  issues.push(...contractPhaseIssues(paths.sqlDir));

  return {
    ok: issues.length === 0,
    issues,
    ddl,
  };
}

function parseArgs(argv) {
  let root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg.startsWith('--root=')) root = arg.slice('--root='.length);
  }
  return { root, json };
}

function main() {
  const { root, json } = parseArgs(process.argv.slice(2));
  const report = evaluateMigrationTimeouts(root);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log('W1-DATA-17 migration timeouts + DDL hazard gate: PASS');
    if (report.ddl?.enforcedFileCount != null) {
      console.log(
        `  DDL scan: ${report.ddl.enforcedFileCount} post-baseline file(s) enforced ` +
          `(${report.ddl.scannedFileCount} total in corpus)`,
      );
    }
    for (const note of report.ddl?.notes ?? []) {
      console.log(`  note: ${note}`);
    }
  } else {
    console.error('W1-DATA-17 migration timeouts + DDL hazard gate: FAIL');
    for (const issue of report.issues) {
      console.error(`  - ${issue}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(entryArg).href) {
  main();
}
