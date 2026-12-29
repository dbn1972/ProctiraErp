#!/usr/bin/env node
/**
 * Unit tests for W1-DATA-17 migration timeout + DDL hazard + lock recovery gate.
 * Run with: node --test tools/scripts/check-migration-timeouts.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, test } from 'node:test';

import {
  applySqlLockRecoveryContract,
  contractPhaseIssues,
  applySqlTimeoutContract,
  databasePackageMigrateContract,
  evaluateDdlHazards,
  evaluateMigrationTimeouts,
  extractCreatedTables,
  findContractPhaseStatements,
  findDdlHazards,
  findForceLiftScans,
  FORCE_LIFT_SCAN_BASELINE,
  isAtOrBeforeBaseline,
  loadDdlHazardWaiver,
  lockRecoveryDrillContract,
  packageJsonDuplicateScriptKeys,
  policyDocContract,
  prismaWrapperContract,
  stripSqlComments,
  timeoutsLibContract,
} from './check-migration-timeouts.mjs';

const GOOD_LIB = `
: "\${MIGRATION_LOCK_TIMEOUT:=5s}"
: "\${MIGRATION_STATEMENT_TIMEOUT:=30min}"
: "\${APPLY_SQL_LOCK_TIMEOUT:=\${MIGRATION_LOCK_TIMEOUT}}"
: "\${APPLY_SQL_STATEMENT_TIMEOUT:=\${MIGRATION_STATEMENT_TIMEOUT}}"
inject_migration_timeout_url() { :; }
export_migration_timeout_pgoptions() { :; }
`;

const GOOD_APPLY = `
# W1-DATA-17
source "$ROOT/tools/scripts/migration-timeouts.sh"
APPLY_SQL_LOCK_TIMEOUT=5s
APPLY_SQL_STATEMENT_TIMEOUT=30min
psql_q() {
  printf "SET lock_timeout TO '%s';\\n" "\${APPLY_SQL_LOCK_TIMEOUT}"
  printf "SET statement_timeout TO '%s';\\n" "\${APPLY_SQL_STATEMENT_TIMEOUT}"
}
# per-file --single-transaction so lock_timeout / lock_not_available does not ledger-write
# recover: re-run after blockers; schema_migrations only after success
schema_migrations
`;

const GOOD_PRISMA = `
# W1-DATA-17
source migration-timeouts.sh
inject_migration_timeout_url
prisma migrate deploy
`;

const GOOD_AUDIT = `
# DATA — W1-DATA-17
lock_timeout and statement_timeout on apply.
Online-safe: CREATE INDEX CONCURRENTLY, ADD CONSTRAINT … NOT VALID then VALIDATE.
`;

const GOOD_COMPLETE = `
# DATA — W1-DATA-17 COMPLETE
Closes PARTIAL→COMPLETE: DDL hazard / expand-contract scan + maintenance-window waiver;
lock-contention recovery drill proves resume after lock_timeout.
`;

const GOOD_README = `
## Migration session timeouts (W1-DATA-17)
Sets lock_timeout / statement_timeout. Prefer CONCURRENTLY and online-safe patterns.
DDL hazard gate + maintenance-window hazard waiver for expand/contract safety.
`;

const GOOD_DRILL = `
# W1-DATA-17
ACCESS EXCLUSIVE lock_timeout lock_not_available
schema_migrations
export async function runLockRecoveryDrill() { /* resume after unlock */ }
`;

const GOOD_WAIVER = {
  baseline: {
    dbSqlMaxFilename: '001_old.sql',
    prismaMigrationMaxDir: '20200101_old',
    reason: 'test baseline',
  },
  waivers: [],
};

function writeFixture({
  lib = GOOD_LIB,
  apply = GOOD_APPLY,
  prisma = GOOD_PRISMA,
  pkgScript = 'bash ../../../tools/scripts/prisma-migrate-deploy.sh',
  audit = GOOD_AUDIT,
  complete = GOOD_COMPLETE,
  readme = GOOD_README,
  drill = GOOD_DRILL,
  waiver = GOOD_WAIVER,
  sqlFiles = {},
  prismaMigrations = {},
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w1-data17-'));
  mkdirSync(join(root, 'tools/scripts'), { recursive: true });
  mkdirSync(join(root, 'packages/shared/database/prisma/migrations'), { recursive: true });
  mkdirSync(join(root, 'docs/audits'), { recursive: true });
  mkdirSync(join(root, 'db/sql'), { recursive: true });
  writeFileSync(join(root, 'tools/scripts/migration-timeouts.sh'), lib);
  writeFileSync(join(root, 'tools/scripts/apply-sql.sh'), apply);
  writeFileSync(join(root, 'tools/scripts/prisma-migrate-deploy.sh'), prisma);
  writeFileSync(join(root, 'tools/scripts/migration-lock-recovery-drill.mjs'), drill);
  writeFileSync(
    join(root, 'tools/scripts/migration-ddl-hazard-waiver.json'),
    JSON.stringify(waiver, null, 2),
  );
  writeFileSync(
    join(root, 'packages/shared/database/package.json'),
    JSON.stringify({ scripts: { 'prisma:migrate:deploy': pkgScript } }, null, 2),
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify(
      {
        scripts: {
          'check:migration-timeouts': 'node tools/scripts/check-migration-timeouts.mjs',
          'check:migration-timeouts:test':
            'node --test tools/scripts/check-migration-timeouts.test.mjs tools/scripts/migration-lock-recovery-drill.test.mjs',
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(root, 'docs/audits/DATA_W1_DATA_17_TIMEOUTS.md'), audit);
  writeFileSync(join(root, 'docs/audits/DATA_W1_DATA_17_COMPLETE.md'), complete);
  writeFileSync(join(root, 'db/README.md'), readme);
  for (const [name, body] of Object.entries(sqlFiles)) {
    writeFileSync(join(root, 'db/sql', name), body);
  }
  for (const [dir, body] of Object.entries(prismaMigrations)) {
    mkdirSync(join(root, 'packages/shared/database/prisma/migrations', dir), { recursive: true });
    writeFileSync(
      join(root, 'packages/shared/database/prisma/migrations', dir, 'migration.sql'),
      body,
    );
  }
  return root;
}

test('timeoutsLibContract requires lock + statement defaults and helpers', () => {
  assert.equal(timeoutsLibContract(GOOD_LIB).length, 0);
  assert.ok(timeoutsLibContract('').some((i) => /missing/.test(i)));
  assert.ok(timeoutsLibContract(': "${MIGRATION_LOCK_TIMEOUT:=5s}"').length > 0);
});

test('applySqlTimeoutContract requires SET lock/statement_timeout', () => {
  assert.equal(applySqlTimeoutContract(GOOD_APPLY).length, 0);
  assert.ok(applySqlTimeoutContract('# W1-DATA-17\nsource migration-timeouts.sh').length > 0);
});

test('applySqlLockRecoveryContract requires resume guidance', () => {
  assert.equal(applySqlLockRecoveryContract(GOOD_APPLY).length, 0);
  assert.ok(applySqlLockRecoveryContract('# W1-DATA-17\nSET lock_timeout').length > 0);
});

test('prismaWrapperContract requires URL injection + migrate deploy', () => {
  assert.equal(prismaWrapperContract(GOOD_PRISMA).length, 0);
  assert.ok(prismaWrapperContract('# W1-DATA-17\nmigrate deploy').length > 0);
});

test('databasePackageMigrateContract rejects bare prisma migrate deploy', () => {
  assert.equal(
    databasePackageMigrateContract(
      JSON.stringify({
        scripts: {
          'prisma:migrate:deploy': 'bash ../../../tools/scripts/prisma-migrate-deploy.sh',
        },
      }),
    ).length,
    0,
  );
  const bare = databasePackageMigrateContract(
    JSON.stringify({ scripts: { 'prisma:migrate:deploy': 'prisma migrate deploy' } }),
  );
  assert.ok(bare.length > 0);
});

test('policyDocContract requires audit + COMPLETE + README coverage', () => {
  assert.equal(policyDocContract(GOOD_AUDIT, GOOD_README, GOOD_COMPLETE).length, 0);
  assert.ok(policyDocContract('', GOOD_README, GOOD_COMPLETE).length > 0);
  assert.ok(policyDocContract(GOOD_AUDIT, '# db', GOOD_COMPLETE).length > 0);
  assert.ok(policyDocContract(GOOD_AUDIT, GOOD_README, '').length > 0);
});

test('lockRecoveryDrillContract requires contention + resume', () => {
  assert.equal(lockRecoveryDrillContract(GOOD_DRILL).length, 0);
  assert.ok(lockRecoveryDrillContract('# empty').length > 0);
});

test('stripSqlComments removes line and block comments', () => {
  const sql = stripSqlComments('CREATE /* x */ INDEX -- bad\n CONCURRENTLY ON t (id);');
  assert.match(sql, /CONCURRENTLY/);
  assert.doesNotMatch(sql, /bad/);
});

test('extractCreatedTables finds CREATE TABLE targets', () => {
  const tables = extractCreatedTables(
    'CREATE TABLE IF NOT EXISTS public.foo (id int);\nCREATE TABLE "Bar" (id int);',
  );
  assert.ok(tables.has('foo'));
  assert.ok(tables.has('bar'));
});

test('findDdlHazards flags blocking index on existing table', () => {
  const hazards = findDdlHazards('CREATE INDEX IF NOT EXISTS foo_idx ON hot_table (id);');
  assert.equal(hazards.length, 1);
  assert.equal(hazards[0].kind, 'blocking_index');
});

test('findDdlHazards allows index on table created in same file', () => {
  const sql = `
CREATE TABLE new_t (id int);
CREATE INDEX new_t_idx ON new_t (id);
`;
  assert.equal(findDdlHazards(sql).length, 0);
});

test('findDdlHazards allows CREATE INDEX CONCURRENTLY', () => {
  assert.equal(
    findDdlHazards('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS x ON hot (id);').length,
    0,
  );
});

test('findDdlHazards flags FK without NOT VALID', () => {
  const hazards = findDdlHazards(
    'ALTER TABLE child ADD CONSTRAINT child_parent_fk FOREIGN KEY (parent_id) REFERENCES parent(id);',
  );
  assert.ok(hazards.some((h) => h.kind === 'validating_constraint'));
});

test('findDdlHazards allows NOT VALID FK', () => {
  assert.equal(
    findDdlHazards(
      'ALTER TABLE child ADD CONSTRAINT child_parent_fk FOREIGN KEY (parent_id) REFERENCES parent(id) NOT VALID;',
    ).length,
    0,
  );
});

test('findDdlHazards flags SET NOT NULL and TYPE rewrite', () => {
  const nn = findDdlHazards('ALTER TABLE t ALTER COLUMN c SET NOT NULL;');
  assert.ok(nn.some((h) => h.kind === 'set_not_null'));
  const ty = findDdlHazards('ALTER TABLE t ALTER COLUMN c TYPE bigint USING c::bigint;');
  assert.ok(ty.some((h) => h.kind === 'column_type_rewrite'));
});

test('isAtOrBeforeBaseline uses inclusive string compare', () => {
  assert.equal(isAtOrBeforeBaseline('075_a.sql', '075_runtime.sql'), true);
  assert.equal(isAtOrBeforeBaseline('076_new.sql', '075_runtime.sql'), false);
});

test('evaluateDdlHazards grandfatheres baseline and fails new hazards', () => {
  const root = writeFixture({
    sqlFiles: {
      '001_old.sql': 'CREATE INDEX old_idx ON hot (id);',
      '002_new.sql': 'CREATE INDEX new_idx ON hot (id);',
    },
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [],
    },
  });
  const report = evaluateDdlHazards(root);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => /002_new\.sql/.test(i)));
  assert.ok(!report.issues.some((i) => /001_old\.sql/.test(i)));
});

test('evaluateDdlHazards accepts maintenance-window waiver', () => {
  const root = writeFixture({
    sqlFiles: {
      '002_new.sql': 'CREATE INDEX new_idx ON hot (id);',
    },
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [
        {
          path: 'db/sql/002_new.sql',
          hazards: ['blocking_index'],
          reason: 'approved cutover window',
          maintenanceWindow: '2026-09-20T02:00Z',
          approvedBy: 'platform',
          expires: '2099-01-01',
        },
      ],
    },
  });
  const report = evaluateDdlHazards(root);
  assert.equal(report.ok, true, report.issues.join('; '));
  assert.ok(report.notes.some((n) => /waived blocking_index/.test(n)));
});

test('evaluateDdlHazards rejects expired waiver', () => {
  const root = writeFixture({
    sqlFiles: {
      '002_new.sql': 'CREATE INDEX new_idx ON hot (id);',
    },
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [
        {
          path: 'db/sql/002_new.sql',
          hazards: ['blocking_index'],
          reason: 'stale',
          maintenanceWindow: '2020-01-01',
          expires: '2020-02-01',
        },
      ],
    },
  });
  const report = evaluateDdlHazards(root, undefined, undefined, new Date('2026-09-14'));
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => /expired/.test(i)));
});

test('loadDdlHazardWaiver requires maintenanceWindow', () => {
  const root = writeFixture({
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [{ path: 'db/sql/x.sql', hazards: ['blocking_index'], reason: 'x' }],
    },
  });
  assert.throws(() =>
    loadDdlHazardWaiver(join(root, 'tools/scripts/migration-ddl-hazard-waiver.json')),
  );
});

test('packageJsonDuplicateScriptKeys rejects duplicate scripts keys', () => {
  const dup = `{
  "scripts": {
    "check:migration-timeouts:test": "node --test tools/scripts/check-migration-timeouts.test.mjs tools/scripts/migration-lock-recovery-drill.test.mjs",
    "check:codeowners": "node tools/scripts/check-codeowners.mjs",
    "check:migration-timeouts:test": "node --test tools/scripts/check-migration-timeouts.test.mjs"
  }
}`;
  const issues = packageJsonDuplicateScriptKeys(dup);
  assert.ok(
    issues.some((i) => /declared 2 times/.test(i)),
    issues.join('; '),
  );
  assert.ok(
    issues.some((i) => /migration-lock-recovery-drill\.test\.mjs/.test(i)),
    issues.join('; '),
  );
});

test('packageJsonDuplicateScriptKeys accepts unique scripts with both suites', () => {
  const good = `{
  "scripts": {
    "check:migration-timeouts": "node tools/scripts/check-migration-timeouts.mjs",
    "check:migration-timeouts:test": "node --test tools/scripts/check-migration-timeouts.test.mjs tools/scripts/migration-lock-recovery-drill.test.mjs"
  }
}`;
  assert.deepEqual(packageJsonDuplicateScriptKeys(good), []);
});

test('evaluateMigrationTimeouts passes a complete fixture', () => {
  const root = writeFixture();
  const report = evaluateMigrationTimeouts(root);
  assert.equal(report.ok, true, report.issues.join('; '));
});

test('evaluateMigrationTimeouts fails when apply-sql omits SET', () => {
  const root = writeFixture({
    apply:
      '# W1-DATA-17\nsource migration-timeouts.sh\nAPPLY_SQL_LOCK_TIMEOUT=1\nAPPLY_SQL_STATEMENT_TIMEOUT=1\n',
  });
  const report = evaluateMigrationTimeouts(root);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => /SET lock_timeout/.test(i)));
});

test('evaluateMigrationTimeouts fails when package uses bare prisma', () => {
  const root = writeFixture({ pkgScript: 'prisma migrate deploy' });
  const report = evaluateMigrationTimeouts(root);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => /prisma-migrate-deploy\.sh|bare/.test(i)));
});

test('evaluateMigrationTimeouts fails on post-baseline DDL hazard', () => {
  const root = writeFixture({
    sqlFiles: {
      '002_bad.sql': 'ALTER TABLE t ALTER COLUMN c SET NOT NULL;',
    },
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [],
    },
  });
  const report = evaluateMigrationTimeouts(root);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => /SET NOT NULL|set_not_null|002_bad/.test(i)));
});

test('repo root passes the live gate', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const report = evaluateMigrationTimeouts(repoRoot);
  assert.equal(report.ok, true, report.issues.join('; '));
});

test('findDdlHazards flags VALIDATE CONSTRAINT that does not lift FORCE RLS', () => {
  const hazards = findDdlHazards('ALTER TABLE students VALIDATE CONSTRAINT students_tenant_fk;');
  const kinds = hazards.map((h) => h.kind);
  assert.ok(
    kinds.includes('validate_under_force_rls'),
    'validating under FORCE RLS scans zero rows and validates nothing',
  );
});

test('findDdlHazards accepts VALIDATE CONSTRAINT that lifts and restores FORCE RLS', () => {
  // The shape db/sql/100 uses: lift, validate, restore, all in one transaction so a
  // failed validation cannot leave the table unforced.
  const hazards = findDdlHazards(`
    DO $p$
    DECLARE was_forced boolean;
    BEGIN
      SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid='public.students'::regclass;
      IF was_forced THEN ALTER TABLE students NO FORCE ROW LEVEL SECURITY; END IF;
      ALTER TABLE students VALIDATE CONSTRAINT students_tenant_fk;
      IF was_forced THEN ALTER TABLE students FORCE ROW LEVEL SECURITY; END IF;
    END
    $p$;
  `);
  assert.equal(
    hazards.filter((h) => h.kind === 'validate_under_force_rls').length,
    0,
    'lifting and restoring FORCE is the approved pattern',
  );
});

test('findDdlHazards flags a lift that is never restored', () => {
  const hazards = findDdlHazards(`
    ALTER TABLE students NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE students VALIDATE CONSTRAINT students_tenant_fk;
  `);
  const h = hazards.find((x) => x.kind === 'validate_under_force_rls');
  assert.ok(h, 'lifting without restoring leaves the table unforced');
  assert.match(h.detail, /never restores/i);
});

test('findDdlHazards detects VALIDATE CONSTRAINT built dynamically', () => {
  // Regression guard. The first version of this rule required a literal
  // `ALTER TABLE <name> VALIDATE CONSTRAINT` and so missed every dynamic form.
  // db/sql/082 and 086 use `ALTER TABLE %s VALIDATE CONSTRAINT` through format(),
  // and 093 builds it inside EXECUTE — and 093's target tables were confirmed
  // relforcerowsecurity = true, so the precise rule passed the one file known to be
  // unsafe. Matching the statement in any form is the weaker signal but the stronger
  // gate.
  const hazards = findDdlHazards(`
    DO $d$
    DECLARE t text;
    BEGIN
      FOREACH t IN ARRAY ARRAY['a','b'] LOOP
        EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %s_tenant_fk', t, t);
      END LOOP;
    END
    $d$;
  `);
  assert.ok(
    hazards.map((h) => h.kind).includes('validate_under_force_rls'),
    'dynamic VALIDATE CONSTRAINT must not escape the gate',
  );
});

// PRC-M433: validate_under_force_rls waivers must name a FORCE-lifting
// remediation migration or carry a future expiry; they can no longer be open-ended.
const FORCE_RLS_VALIDATE_SQL = `
  DO $d$ BEGIN
    EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %s_tenant_fk', 'hot', 'hot');
  END $d$;
`;
const FORCE_RLS_REMEDIATION_SQL = `
  DO $d$ BEGIN
    EXECUTE 'ALTER TABLE hot NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE hot VALIDATE CONSTRAINT hot_tenant_fk';
    EXECUTE 'ALTER TABLE hot FORCE ROW LEVEL SECURITY';
  END $d$;
`;

function forceRlsWaiverFixture(extra, sqlFiles = {}) {
  return writeFixture({
    sqlFiles: { '002_validate.sql': FORCE_RLS_VALIDATE_SQL, ...sqlFiles },
    waiver: {
      baseline: { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' },
      waivers: [
        {
          path: 'db/sql/002_validate.sql',
          hazards: ['validate_under_force_rls'],
          reason: 'validated before FORCE lifting existed',
          maintenanceWindow: '2026-09-21 rule introduction',
          approvedBy: 'repository owner',
          ...extra,
        },
      ],
    },
  });
}

test('PRC-M433: a validate_under_force_rls waiver with neither remediatedBy nor expires fails', () => {
  const report = evaluateDdlHazards(
    forceRlsWaiverFixture({}),
    undefined,
    undefined,
    new Date('2026-10-26'),
  );
  assert.equal(report.ok, false);
  assert.ok(
    report.issues.some((i) =>
      /002_validate\.sql: validate_under_force_rls waiver needs remediatedBy/.test(i),
    ),
    report.issues.join('; '),
  );
});

test('PRC-M433: remediatedBy must be an existing db/sql file that lifts and restores FORCE', () => {
  const missing = evaluateDdlHazards(
    forceRlsWaiverFixture({ remediatedBy: 'db/sql/003_absent.sql' }),
    undefined,
    undefined,
    new Date('2026-10-26'),
  );
  assert.equal(missing.ok, false);
  assert.ok(
    missing.issues.some((i) => /not an existing db\/sql file/.test(i)),
    missing.issues.join('; '),
  );

  const noLift = evaluateDdlHazards(
    forceRlsWaiverFixture(
      { remediatedBy: 'db/sql/003_fix.sql' },
      { '003_fix.sql': '-- NO FORCE ROW LEVEL SECURITY only in a comment\nSELECT 1;' },
    ),
    undefined,
    undefined,
    new Date('2026-10-26'),
  );
  assert.equal(noLift.ok, false);
  assert.ok(
    noLift.issues.some((i) => /does not lift and restore FORCE ROW LEVEL SECURITY/.test(i)),
    noLift.issues.join('; '),
  );

  const ok = evaluateDdlHazards(
    forceRlsWaiverFixture(
      { remediatedBy: 'db/sql/003_fix.sql' },
      { '003_fix.sql': FORCE_RLS_REMEDIATION_SQL },
    ),
    undefined,
    undefined,
    new Date('2026-10-26'),
  );
  assert.equal(ok.ok, true, ok.issues.join('; '));
});

test('PRC-M433: a future expires keeps the waiver; a past one fails', () => {
  const future = evaluateDdlHazards(
    forceRlsWaiverFixture({ expires: '2027-01-24' }),
    undefined,
    undefined,
    new Date('2026-10-26'),
  );
  assert.equal(future.ok, true, future.issues.join('; '));
  const past = evaluateDdlHazards(
    forceRlsWaiverFixture({ expires: '2027-01-24' }),
    undefined,
    undefined,
    new Date('2027-02-01'),
  );
  assert.equal(past.ok, false);
  assert.ok(
    past.issues.some((i) => /expired 2027-01-24/.test(i)),
    past.issues.join('; '),
  );
});

test('PRC-M433: every shipped validate_under_force_rls waiver is remediated or dated', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const loaded = loadDdlHazardWaiver(join(root, 'tools/scripts/migration-ddl-hazard-waiver.json'));
  const forceRls = loaded.waivers.filter((w) => w.hazards.includes('validate_under_force_rls'));
  assert.equal(forceRls.length, 6);
  for (const w of forceRls) {
    assert.ok(w.remediatedBy || w.expires, `${w.path} needs remediatedBy or expires`);
  }
  assert.deepEqual(
    forceRls
      .filter((w) => w.remediatedBy)
      .map((w) => w.path)
      .sort(),
    [
      'db/sql/086_validate_cross_domain_fk_staff_ops.sql',
      'db/sql/093_developer_portal_tenant_fks.sql',
    ],
  );
});

// Prod-readiness c3 (PRC-M258): contract-phase statements need a released-in marker.
describe('contract-phase rule (expand -> deploy -> contract)', () => {
  it('detects drop/rename/type changes on existing tables only', () => {
    const found = findContractPhaseStatements(`
      ALTER TABLE public.students DROP COLUMN legacy_code;
      DROP TABLE IF EXISTS old_fees;
      ALTER TABLE guardians RENAME COLUMN phone TO mobile;
      ALTER TABLE invoices RENAME TO fee_invoices;
      ALTER TABLE marks ALTER COLUMN score TYPE numeric(6,2);
      ALTER TABLE x ALTER COLUMN y SET DATA TYPE text;
      CREATE TABLE fresh (id uuid);
      ALTER TABLE fresh DROP COLUMN id;
      ALTER INDEX idx_a RENAME TO idx_b;
      ALTER TABLE t DROP CONSTRAINT c;
      -- DROP TABLE commented_out;
    `);
    assert.deepEqual(found.map((f) => `${f.kind}:${f.table}`).sort(), [
      'alter_column_type:marks',
      'alter_column_type:x',
      'drop_column:students',
      'drop_table:old_fees',
      'rename_column:guardians',
      'rename_table:invoices',
    ]);
  });

  it('fails a post-baseline file without the marker, passes with it, exempts <= 331', () => {
    const dir = mkdtempSync(join(tmpdir(), 'contract-phase-'));
    try {
      writeFileSync(join(dir, '300_old.sql'), 'ALTER TABLE a DROP COLUMN b;\n');
      writeFileSync(join(dir, '340_drop.sql'), 'ALTER TABLE a DROP COLUMN b;\n');
      writeFileSync(join(dir, '341_expand.sql'), 'ALTER TABLE a ADD COLUMN c text;\n');
      writeFileSync(
        join(dir, '342_contract.sql'),
        '-- proctira:contract-phase released-in=6272545a0ed2\nALTER TABLE a RENAME COLUMN b TO c;\n',
      );
      const issues = contractPhaseIssues(dir);
      assert.equal(issues.length, 1, issues.join('\n'));
      assert.match(
        issues[0],
        /db\/sql\/340_drop\.sql: contract-phase change \(drop_column on "a"\)/,
      );
      writeFileSync(
        join(dir, '343_bad_marker.sql'),
        '-- proctira:contract-phase released-in=\nDROP TABLE a;\n',
      );
      assert.equal(contractPhaseIssues(dir).length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every db/sql file on disk satisfies the rule', () => {
    assert.deepEqual(
      contractPhaseIssues(join(dirname(fileURLToPath(import.meta.url)), '../../db/sql')),
      [],
    );
  });
});

// PRT-T03-1 (prod-readiness T3, 2026-12-18): 369 lifted FORCE ROW LEVEL SECURITY
// around a self-join preflight. ALTER TABLE ... NO FORCE takes ACCESS EXCLUSIVE and
// holds it to COMMIT, so every read of section_meetings / sections waited 43.6 s at
// 2 x 25,000 students. Lifting FORCE is only needed around VALIDATE CONSTRAINT;
// preflight reads go under app.platform_admin (263 / 370) or app.tenant_id.
describe('scan_under_force_lift rule (PRT-T03-1)', () => {
  const sqlDir = join(dirname(fileURLToPath(import.meta.url)), '../../db/sql');
  const SCAN_UNDER_LIFT = `
    DO $p$
    DECLARE was_forced boolean; n bigint;
    BEGIN
      SELECT relforcerowsecurity INTO was_forced FROM pg_class WHERE oid = 'public.students'::regclass;
      IF was_forced THEN ALTER TABLE students NO FORCE ROW LEVEL SECURITY; END IF;
      SELECT count(*) INTO n FROM students a JOIN students b ON b.tenant_id = a.tenant_id;
      IF was_forced THEN ALTER TABLE students FORCE ROW LEVEL SECURITY; END IF;
    END
    $p$;
  `;

  it('flags the measured 369 preflight (self-join read while FORCE is lifted)', () => {
    const sql = readFileSync(
      join(sqlDir, '369_section_meeting_cross_bell_clash_guard.sql'),
      'utf8',
    );
    const hazards = findForceLiftScans(sql);
    assert.equal(hazards.length, 1, JSON.stringify(hazards));
    assert.equal(hazards[0].kind, 'scan_under_force_lift');
    assert.match(hazards[0].detail, /section_meetings/);
  });

  it('flags a read built dynamically inside the lifted span (367 shape)', () => {
    const hazards = findForceLiftScans(`
      DO $d$ BEGIN
        EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('SELECT count(*) FROM %I WHERE %I IS NOT NULL', t, c) INTO n;
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
      END $d$;
    `);
    assert.equal(hazards.length, 1);
    assert.match(hazards[0].detail, /\(dynamic\)/);
  });

  it('flags a read after a lift that is never restored', () => {
    const hazards = findForceLiftScans(`
      ALTER TABLE students NO FORCE ROW LEVEL SECURITY;
      SELECT count(*) FROM students;
    `);
    assert.equal(hazards.length, 1);
  });

  it('accepts lift -> VALIDATE CONSTRAINT -> restore with only catalog reads', () => {
    for (const file of [
      '230_timetable_section_meeting_subject_persist.sql',
      '364_library_item_institution_link.sql',
    ]) {
      assert.deepEqual(findForceLiftScans(readFileSync(join(sqlDir, file), 'utf8')), [], file);
    }
    assert.deepEqual(
      findForceLiftScans(`
        DO $p$ DECLARE was_forced boolean; BEGIN
          ALTER TABLE students NO FORCE ROW LEVEL SECURITY;
          IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
                          WHERE c.conname = 'x' AND c.convalidated IS DISTINCT FROM false) THEN
            RAISE NOTICE 'x';
          END IF;
          ALTER TABLE students VALIDATE CONSTRAINT students_tenant_fk;
          ALTER TABLE students FORCE ROW LEVEL SECURITY;
        END $p$;
      `),
      [],
    );
  });

  it('accepts a preflight read under app.platform_admin with FORCE never lifted (370 shape)', () => {
    assert.deepEqual(
      findForceLiftScans(readFileSync(join(sqlDir, '370_billing_document_uniqueness.sql'), 'utf8')),
      [],
    );
  });

  it('enforces files after the cutoff, grandfathers earlier ones, honours a waiver', () => {
    const waiverBase = { dbSqlMaxFilename: '001_old.sql', prismaMigrationMaxDir: '20200101_old' };
    const root = writeFixture({
      sqlFiles: { [FORCE_LIFT_SCAN_BASELINE]: SCAN_UNDER_LIFT, '999_new.sql': SCAN_UNDER_LIFT },
      waiver: { baseline: waiverBase, waivers: [] },
    });
    try {
      const report = evaluateDdlHazards(root);
      assert.equal(report.ok, false);
      assert.deepEqual(
        report.findings.map((f) => `${f.path}:${f.kind}`),
        ['db/sql/999_new.sql:scan_under_force_lift'],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const waived = writeFixture({
      sqlFiles: { '999_new.sql': SCAN_UNDER_LIFT },
      waiver: {
        baseline: waiverBase,
        waivers: [
          {
            path: 'db/sql/999_new.sql',
            hazards: ['scan_under_force_lift'],
            reason: 'policy does not admit app.platform_admin; read paused for the window',
            maintenanceWindow: '2027-01-10T02:00Z',
          },
        ],
      },
    });
    try {
      const report = evaluateDdlHazards(waived);
      assert.equal(report.ok, true, report.issues.join('; '));
    } finally {
      rmSync(waived, { recursive: true, force: true });
    }
  });
});
