/**
 * AIT-T08-006 (live): after a restore, the migrator must own the schema so the
 * next release can migrate.
 *
 * backup (tools/scripts/pg-backup.sh, as the bootstrap superuser, which may
 * bypass RLS) → fresh scratch database shaped like a new cluster (owned by the
 * migrator, uuid-ossp + pgcrypto created by the superuser, as
 * db/docker-init/02_local_passwords.sh / bootstrap-db-roles.sh do) →
 * tools/scripts/pg-restore.sh as the MIGRATOR with RESTORE_AS_ROLE →
 * tools/scripts/run-target-database-migrations.sh as the migrator must PASS,
 * every public relation must be owned by the migrator, and the runtime role
 * must read the restored tenant rows under RLS.
 *
 * Env: MIGRATOR_DATABASE_URL (migrated source, migrator role),
 *      BOOTSTRAP_DATABASE_URL (superuser on the same cluster, any database),
 *      DATABASE_URL (runtime role proctira_app). Skipped without them; the CI
 *      live gate sets all three and fails on a skip.
 * Run: pnpm exec vitest run --config tools/vitest.live-gate.config.ts \
 *        tools/scripts/__tests__/pg-restore-migrator.live.test.ts
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MIGRATOR = process.env.MIGRATOR_DATABASE_URL ?? '';
const BOOTSTRAP = process.env.BOOTSTRAP_DATABASE_URL ?? '';
const RUNTIME = process.env.DATABASE_URL ?? '';
const enabled = Boolean(MIGRATOR && BOOTSTRAP && RUNTIME);
const SCRATCH = `proctira_restore_live_${process.pid}`;

/** Same URL, other database. */
function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
/**
 * Async child process (keeps the vitest worker's event loop free during the
 * minute-long migrate step; spawnSync starves its RPC heartbeat).
 */
function sh(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ status: number | null; out: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolveRun({ status, out }));
  });
}
const psql = (url: string, sql: string) =>
  sh('psql', [url, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql]);

const work = mkdtempSync(join(tmpdir(), 'pg-restore-migrator-'));
afterAll(() => {
  if (enabled) {
    spawnSync('psql', [BOOTSTRAP, '-c', `DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`], {
      stdio: 'ignore',
    });
  }
  rmSync(work, { recursive: true, force: true });
});

describe.skipIf(!enabled)('pg-restore.sh as the migrator (AIT-T08-006)', () => {
  it('restores a migrator-owned schema that the next release can migrate', async () => {
    const sourceDb = new URL(MIGRATOR).pathname.slice(1);
    const migratorRole = decodeURIComponent(new URL(MIGRATOR).username);
    const sourceBootstrap = withDb(BOOTSTRAP, sourceDb);
    const scratchMigrator = withDb(MIGRATOR, SCRATCH);
    const scratchRuntime = withDb(RUNTIME, SCRATCH);

    // Source fixture: the count the runtime role must see for one tenant.
    const tenant = await psql(sourceBootstrap, 'SELECT id FROM tenants ORDER BY id LIMIT 1');
    expect(tenant.status, tenant.out).toBe(0);
    const tenantId = tenant.out.trim().split('\n')[0];
    expect(tenantId, 'migrated source needs at least one tenant').toMatch(/[0-9a-f-]{8,}/);
    const sourceTenants = (await psql(sourceBootstrap, 'SELECT count(*) FROM tenants')).out
      .trim()
      .split('\n')[0];

    // 1) Backup with the shipped script.
    const backup = await sh('bash', ['tools/scripts/pg-backup.sh'], {
      DATABASE_URL: sourceBootstrap,
      BACKUP_DIR: work,
      BACKUP_ALLOW_PLAINTEXT: '1',
      BACKUP_RETENTION_DAYS: '0',
    });
    expect(backup.status, backup.out).toBe(0);
    const dump = readdirSync(work).find((f) => f.endsWith('.dump'));
    expect(dump).toBeTruthy();

    // 2) Fresh database shaped like a new cluster's application database.
    for (const sql of [
      `DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`,
      `CREATE DATABASE ${SCRATCH} OWNER ${migratorRole}`,
    ]) {
      const r = await psql(BOOTSTRAP, sql);
      expect(r.status, r.out).toBe(0);
    }
    const scratchBootstrap = withDb(BOOTSTRAP, SCRATCH);
    // A fresh cluster already has the superuser-owned extensions (bootstrap:
    // uuid-ossp, pgcrypto; postgis images also add postgis*). Extensions the
    // migrator created (btree_gist) are left for pg-restore.sh to create.
    const superExts = await psql(
      sourceBootstrap,
      `SELECT e.extname FROM pg_extension e JOIN pg_roles r ON r.oid = e.extowner
          WHERE r.rolsuper AND e.extname <> 'plpgsql' ORDER BY 1`,
    );
    expect(superExts.status, superExts.out).toBe(0);
    const extensions = superExts.out.split('\n').filter((x) => /^[a-z0-9_-]+$/.test(x));
    for (const sql of [
      ...extensions.map((x) => `CREATE EXTENSION IF NOT EXISTS "${x}" CASCADE`),
      `GRANT USAGE, CREATE ON SCHEMA public TO ${migratorRole}`,
      'GRANT USAGE ON SCHEMA public TO proctira_app',
      `GRANT CONNECT ON DATABASE ${SCRATCH} TO proctira_app`,
    ]) {
      const r = await psql(scratchBootstrap, sql);
      expect(r.status, r.out).toBe(0);
    }

    // 3) Restore AS THE MIGRATOR (no superuser in the restore session).
    const restore = await sh('bash', ['tools/scripts/pg-restore.sh', join(work, dump as string)], {
      DATABASE_URL: scratchMigrator,
      RESTORE_AS_ROLE: migratorRole,
      RESTORE_CONFIRM_DB: SCRATCH,
    });
    expect(restore.status, restore.out).toBe(0);
    expect(restore.out).toMatch(/every restored public relation is owned by/);

    // 4) Ownership: nothing in public left to the superuser.
    const notOwned = await psql(
      scratchBootstrap,
      `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S')
            AND pg_get_userbyid(c.relowner) <> '${migratorRole}'
            AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
    );
    expect(notOwned.out.trim()).toBe('0');

    // 5) The next release migrates as the migrator (prisma + apply-sql + contract).
    const migrate = await sh('bash', ['tools/scripts/run-target-database-migrations.sh'], {
      MIGRATOR_DATABASE_URL: scratchMigrator,
      MIGRATOR_ROLE_EXPECTED: migratorRole,
    });
    expect(migrate.status, migrate.out.slice(-4000)).toBe(0);
    expect(migrate.out).toMatch(/run-target-database-migrations: PASS/);

    // 6) The runtime role reads restored tenant rows under RLS (grants re-applied).
    const runtime = await sh('psql', [
      scratchRuntime,
      '-v',
      'ON_ERROR_STOP=1',
      '-At',
      '-c',
      `SELECT set_config('app.tenant_id', '${tenantId}', false)`,
      '-c',
      'SELECT count(*) FROM tenants',
    ]);
    expect(runtime.status, runtime.out).toBe(0);
    const seen = Number(runtime.out.trim().split('\n').pop());
    expect(seen).toBeGreaterThanOrEqual(1);
    expect(seen).toBeLessThanOrEqual(Number(sourceTenants));
  }, 900_000);
});
