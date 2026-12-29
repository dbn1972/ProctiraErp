# Migration deploy procedure (expand → deploy → contract)

**Owner:** platform / data. **Applies to:** every schema change that ships through
`.github/workflows/deploy.yml` (staging and production).
**Related:** [database-migration-rollback](../runbooks/database-migration-rollback.md),
[release runbook](../runbooks/release.md), [backup and PITR policy](./backup-and-pitr-policy.md).

ProctiraERP deploys with a rolling update (`maxUnavailable: 0`). For a few
minutes the previous release (N-1) and the new one (N) serve traffic against
the **same** database. Every migration must therefore be safe for N-1 to keep
running on the new schema. The rehearsal measures this: `R3` runs N's
migrations while N-1 serves (`tools/scripts/prod-rehearsal/run.sh R3`).

## 1. What the pipeline does

| Order | deploy.yml job              | What it runs                                                                                                                                                                                                 | Fails closed when                                                                                                                                           |
| ----- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `predeploy-backup`          | `bash tools/scripts/predeploy-backup.sh`: one Job from the platform `pg-backup` CronJob, waits for `Complete` (default 1800 s) and prints the artifact                                                       | the CronJob is missing (except on a fresh database: `MIGRATOR_DATABASE_URL` shows 0 application tables), the CronJob list fails, the Job fails or times out |
| 2     | `migrate-database`          | `bash tools/scripts/run-target-database-migrations.sh` as `MIGRATOR_DATABASE_URL`: role check (NOSUPERUSER, NOBYPASSRLS), `prisma migrate deploy`, `apply-sql.sh` with `APPLY_STRICT_FKS=1`, schema contract | the role is wrong, any statement fails, a lock is not acquired within `lock_timeout`                                                                        |
| 3     | `runtime-role-gate`         | `bash tools/scripts/assert-runtime-database-role.sh` and `bash tools/scripts/assert-runtime-schema-ready.sh` against the runtime `DATABASE_URL`                                                              | the runtime role is owner/superuser/BYPASSRLS or the schema lags the build                                                                                  |
| 4     | `deploy`, `deploy-platform` | rollout of N (`tools/scripts/deploy-service-helm.sh`, `tools/scripts/deploy-platform-helm.sh`)                                                                                                               | `--atomic` rolls the release back on failure                                                                                                                |

Migrations only run after a fresh backup exists, and no pod of N starts before
the schema is migrated.

## 2. Expand, deploy, contract

Split every breaking change into releases:

1. **Expand** (release N): add the new shape next to the old one. New tables,
   nullable columns, new indexes `CONCURRENTLY`, FKs/CHECKs `NOT VALID` then
   `VALIDATE CONSTRAINT` in a later file, backfills in batches. N-1 keeps
   working because nothing it reads or writes changed.
2. **Deploy** (release N): code reads the new shape (and tolerates the old one
   while backfills finish). Writes go to both shapes when needed.
3. **Contract** (release N+1 or later, after N is live everywhere): drop or
   rename the old column/table, change a type, tighten `NOT NULL`.

The contract step is enforced in CI. `node tools/scripts/check-migration-timeouts.mjs`
(`pnpm check:migration-timeouts`) fails any new `db/sql` file after
`331_fee_reconciliation_uidx.sql` that contains `DROP COLUMN`, `DROP TABLE`,
`RENAME COLUMN`, `ALTER TABLE ... RENAME TO` or `ALTER COLUMN ... TYPE` on a
table it did not create, unless the file carries:

```sql
-- proctira:contract-phase released-in=<sha-or-tag>
```

`<sha-or-tag>` names the release whose code no longer reads the old shape. The
reviewer checks that this release is deployed to production before approving.
Online-DDL hazards (blocking index, validating constraint, `SET NOT NULL`, table
rewrite, `VALIDATE` under FORCE RLS, and for files after `383_…` a table read
while FORCE RLS is lifted) are a separate rule in the same gate and
need either the safe pattern or a waiver in
`tools/scripts/migration-ddl-hazard-waiver.json` with a maintenance window.

Upgrading a populated database from before `369_section_meeting_cross_bell_clash_guard.sql`:
369 lifts FORCE RLS on `section_meetings`, `sections` and `bell_periods` around a
self-join preflight. All three tables are blocked to the app until 369 commits.
The production-scale rehearsal measured 43.6 s at 2 tenants × 25,000 students
(66,400 meetings) and projects about 220 s at 5 times that volume. The file is
checksum-locked and cannot change, so schedule such an upgrade in a maintenance
window of at least that length or pause timetable traffic. A fresh install or a
database already at 369 or later is not affected
(`docs/testing/prod-readiness/2026-12-17/t03/results.md`).

## 3. Lock and statement timeouts

`tools/scripts/migration-timeouts.sh` sets, on every migration session:

| Variable                      | Default | Meaning                                                           |
| ----------------------------- | ------- | ----------------------------------------------------------------- |
| `MIGRATION_LOCK_TIMEOUT`      | `5s`    | give up instead of queueing app traffic behind `ACCESS EXCLUSIVE` |
| `MIGRATION_STATEMENT_TIMEOUT` | `30min` | upper bound for one statement                                     |

`APPLY_SQL_LOCK_TIMEOUT` / `APPLY_SQL_STATEMENT_TIMEOUT` are aliases. Never
clear `lock_timeout` in production; raise it only for a rehearsed window.

A lock timeout aborts the file; it is not recorded in `schema_migrations`, so
re-running the deploy resumes at that file. The recovery path is drilled in CI
and can be run by hand against a scratch database:

```bash
DRILL_DATABASE_URL=postgresql://postgres:...@localhost:5432/postgres DRILL_CONFIRM=1 \
  node tools/scripts/migration-lock-recovery-drill.mjs --confirm
```

(`pnpm check:migration-lock-recovery` runs the same drill.)

## 4. Pre-deploy backup

`predeploy-backup` needs `KUBECONFIG` for the environment and the platform
release installed (it creates `predeploy-<sha12>-<run>-<attempt>` from the
`*-pg-backup` CronJob labelled `app.kubernetes.io/part-of=proctira-platform`).
The Job uses the CronJob's backup role, age recipient and offsite upload, so the
artifact lands where the daily dumps land. The job summary prints the artifact
name; record it in the release ticket as the rollback point.

First install: the CronJob does not exist yet (deploy-platform creates it after
migrate-database). The job then counts application tables as the migrator
(ordinary/partitioned tables outside the system schemas that no extension owns)
and continues only at 0, with a warning in the summary. Any table, a failed query
or a missing `MIGRATOR_DATABASE_URL` fails the deploy. There is no variable or
input that skips the backup.

`pg-backup.sh` checks every dump with `pg_restore --list` before it encrypts and
keeps it, so a `Complete` Job means a readable archive. The Job runs the dr-tools
image already in the cluster: the first deploy that carries this check still
backs up with the previous image's script (no `--list` check); later deploys use
the new one.

Manual equivalent (break-glass, kube context set):

```bash
ENVIRONMENT=production HEAD_SHA=<40-hex sha> RUN_ID=manual \
  bash tools/scripts/predeploy-backup.sh
```

## 5. Rollback rules (forward-only schema)

- The schema is never rolled back by the pipeline. `rollback.yml` rolls back
  **images** only; N-1 must keep working on N's schema, which is what
  expand/contract guarantees.
- A wrong migration is fixed by a new forward migration (next free number).
  Never edit or delete a shipped file: `schema_migrations` stores its sha256.
- Data loss or corruption caused by a migration: restore the pre-deploy backup
  into a new database ([restore runbook](../runbooks/restore.md)), verify, then
  switch. Writes after the backup are lost; the window is the time between
  `predeploy-backup` and the switch.

## 6. Checklist for a migration PR

- [ ] Expand-only, or carries the contract-phase marker for a released change.
- [ ] `pnpm check:migration-timeouts` and `pnpm check:migration-timeouts:test` pass.
- [ ] `pnpm check:strict-tenant-fks`, `pnpm check:tenant-id-indexes`,
      `pnpm check:prisma-sql-drift` pass.
- [ ] New tenant tables: `ENABLE` **and** `FORCE ROW LEVEL SECURITY`
      (`node tools/scripts/check-force-rls.mjs --live` proves it on the applied CI database).
- [ ] Bumps `CURRENT_RUNTIME_SCHEMA_MIGRATION` in
      `packages/shared/database/src/schema-readiness.ts`.
- [ ] Large backfills run in batches outside the migration, or in a waived window.
