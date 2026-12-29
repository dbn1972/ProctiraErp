# T3 migration rehearsal at production scale: results (RUN step)

Lane folder `T/t03-migration-rehearsal` (`T` = `.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17`).
RUN worktree `W/prt1217-t03-run` at base `77728d4b0323` (schema top 375); baseline worktree `W/prt1217-t03-baseline`
at `171fbf47` (schema top 333). No product code was changed. Measured 2026-12-18 06:55–11:10 UTC.

## Verdicts

| #   | Criterion (plan §8 T3)       | Target                                             | Measured                                                                                                                                                                                                                                                                                                                                                                                                                                           | Verdict              | Evidence                                                                                           |
| --- | ---------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | Wall time per migration      | ≤ 15 min                                           | Worst file apply **43.95 s** (369). Worst single runner invocation 169.7 s (369; the other ~126 s of every invocation is the runner re-checking the ledger of all ≤ 333 files and the privilege sync, not the migration). Full production runner afterwards (no-op, contract + FORCE-RLS check): 79.9 s, PASS                                                                                                                                      | **PASS**             | `evidence/migrate/windows.jsonl`, `evidence/analysis.md`, `evidence/migrate-final-full-runner.log` |
| 2a  | Blocking lock on a hot table | none held > 5 s                                    | **369 held AccessExclusiveLock on `section_meetings` and `sections` (and `bell_periods`) for 43.6 s** (437 consecutive 100 ms sightings). Every other migration: worst 0.105 s (360, `tenants`); 361 took AccessExclusive on 14 hot tables for ≤ 0.093 s                                                                                                                                                                                           | **FAIL** (PRT-T03-1) | `evidence/run/locks.jsonl`, `evidence/analysis.json`                                               |
| 2b  | Hot-table probe op wait      | no op > 5 s                                        | During 369: `section_meetings` read waited **43,650.7 ms**, `sections` read **43,643.9 ms**. Outside 369, worst op on any probed table 499.4 ms (CPU-quota throttling of probe and DB; idle baseline max 200.5 ms). 601,040 probe ops, 0 errors                                                                                                                                                                                                    | **FAIL** (PRT-T03-1) | `evidence/run/probe.jsonl`, `evidence/analysis.md`                                                 |
| 3   | Row counts reconcile         | equal except rows a migration is written to change | All 267 pre-existing tables equal before/after except: `tenants` 2 → 3 (360 inserts the reserved platform audit tenant), `schema_migrations` 223 → 241 (+18 files), `schema_migration_phases` 253 → 301 (+48 = phases of 334 (7), 364 (7), 365 (5), 366 (5), 368 (4), 370 (10), 371 (10)); 4 new tables at 0 rows (372–375). 350 and 362 change no rows (350 adds functions only; 362's preflight requires its 3 tables to be empty and they were) | **PASS**             | `evidence/counts/pre-migration.tsv`, `post-migration.tsv`, `after-<file>.tsv` per migration        |

On the plan's ten listed hot tables alone (students, enrollments, student_attendance, parent_fee_invoices,
parent_fee_payments, grade_entries, audit_log_entries, staff, institutions, tenants), criterion 2 passes: worst blocking
lock 0.105 s, worst probe op 301.6 ms during 369 and 499.4 ms overall. The lane added `section_meetings` and `sections`
to the hot set (decision PRT-T03-D2) because every teacher-scoped request reads `section_meetings`
(`apps/api-gateway/src/teaching-scope.ts`, `packages/backend/student/src/pg-teacher-student-scope.ts`,
`packages/backend/gradebook/src/pg-gradebook-repository.ts`), and an AccessExclusiveLock blocks those reads. At the 5×
projection `section_meetings` reaches ≈ 332,000 rows, which also meets the plan's "≥ 100k rows" hot rule.

Effective runner settings (from every log): `lock_timeout=5s statement_timeout=30min` (W1-DATA-17 defaults,
`tools/scripts/migration-timeouts.sh`). 0 lock-timeout cancellations, 0 migration errors, 18/18 exit 0.

## Per-migration worst duration and lock

File apply = from `==> Applying` to `==> Domain SQL apply complete` in the runner log. Locks are DML-blocking modes
(ShareLock or stronger) held by the migrator, sampled every 100 ms (a lock shorter than one interval shows as 0 s or
is missed; the probe waits bound it). "Rows" = largest table the migration scans, indexes or validates; rate = rows / file apply s.

| Migration                                      | File apply s                  | Worst DML-blocking lock (table, mode, held s)                                            | Worst probe op ms | Rows scanned (table)                 | Rows/s                         |
| ---------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------- | ----------------- | ------------------------------------ | ------------------------------ |
| 334_payroll_posted_current_chain               | 6.70 (7 phases, CONCURRENTLY) | none sampled                                                                             | 295.1             | 0 (staff_payroll_runs)               | n/a                            |
| 350_privacy_consent_retention_purge            | 0.30                          | none                                                                                     | 389.6             | 0 (functions only)                   | n/a                            |
| 360_platform_audit_tenant                      | 0.61                          | tenants AccessExclusive 0.105                                                            | 393.9             | 2 (tenants)                          | n/a                            |
| 361_platform_tenant_rls_guard                  | 0.60                          | grade_entries (and 13 other hot tables, 265 RLS tables in one txn) AccessExclusive 0.093 | 301.9             | catalog only                         | 265 policies in 0.6 s          |
| 362_retire_unconsumed_registry_tables          | 0.23                          | none                                                                                     | 301.5             | 0                                    | n/a                            |
| 363_hostel_institution_link                    | 0.33                          | none sampled                                                                             | 391.9             | 40 (hostels)                         | n/a                            |
| 364_library_item_institution_link              | 6.60 (7 phases)               | library_items AccessExclusive < 0.1 (FK validate under FORCE lift)                       | 499.4             | 120,000 (library_items)              | 18,200                         |
| 365_staff_identity_live_uidx                   | 5.00 (5 phases)               | none sampled                                                                             | 300.4             | 3,400 (staff)                        | 680 (phase overhead dominates) |
| 366_subject_code_live_uidx                     | 4.99 (5 phases)               | subjects AccessExclusive < 0.1                                                           | 296.9             | 16 (subjects)                        | n/a                            |
| 367_transport_date_time_checks                 | 0.35                          | none sampled                                                                             | 300.3             | 6,600 (routes+stops+vehicles)        | 18,900                         |
| 368_library_loan_open_per_copy_uidx            | 4.40 (4 phases)               | none sampled                                                                             | 298.1             | 300,000 (library_loans)              | 68,200                         |
| **369_section_meeting_cross_bell_clash_guard** | **43.95**                     | **section_meetings / sections / bell_periods AccessExclusive 43.622**                    | **43,650.7**      | 66,400 (section_meetings, self-join) | 1,510                          |
| 370_billing_document_uniqueness                | 8.80 (10 phases)              | none                                                                                     | 302.1             | 0 (control_plane_documents)          | n/a                            |
| 371_report_run_idempotency_reaper              | 8.60 (10 phases)              | none sampled                                                                             | 391.9             | 40,000 (report_runs)                 | 4,650                          |
| 372_install_bootstrap_runs                     | 0.59                          | none (new table)                                                                         | 392.1             | 0                                    | n/a                            |
| 373_install_bootstrap_audit                    | 0.50                          | install_bootstrap_runs AccessExclusive < 0.1 (new, empty)                                | 301.4             | 0                                    | n/a                            |
| 374_lms_quiz_attempt_starts                    | 0.60                          | none                                                                                     | 294.5             | 0                                    | n/a                            |
| 375_lms_practice_items                         | 0.60                          | none                                                                                     | 397.8             | 0                                    | n/a                            |

Phase-ledger files spend 0.6–0.9 s per phase (`evidence/phases.json`), mostly psql session start and the phase-ledger
insert, so their rows/s are lower bounds.

## Why 369 locks for 44 s, and how it scales

369 runs in one per-file transaction. Its preflight does `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` on
`section_meetings`, `sections` and `bell_periods` (AccessExclusiveLock, held to commit), then counts clashing meeting
pairs with a self-join of `section_meetings` on `(tenant_id, day_of_week)`. That join compares every pair of a tenant's
meetings on the same weekday: 110,058,760 candidate rows removed by the join filter at this volume
(`evidence/explain-369.txt`, EXPLAIN ANALYZE 43.6 s). Cost grows with tenants × (meetings per tenant per weekday)².
Measured: one tenant alone 1.8 s (the planner chose a better plan), one institution 8.4 s (worse plan), both tenants 43.6 s.

Projection (risk, not pass/fail; same 0.85-CPU cap, same plan): 5× volume as 10 tenants of 25,000 students ≈ 220 s lock;
5× as one 125,000-student tenant ≈ 25 × per-tenant cost, several minutes. Faster production cores lower these figures
but the lock stays above 5 s at this volume unless the preflight stops lifting FORCE.

Exposure today: 369 is already applied on UAT (N-1 `f0afbdaa` has it). A fresh production install applies 369 on an
empty database, where it takes milliseconds. The lock only bites a populated database upgraded across 369, and every
later migration that uses the same "lift FORCE, then scan" preflight pattern (60 files in `db/sql` contain
`NO FORCE ROW LEVEL SECURITY`; the DDL hazard gate flags it only around VALIDATE CONSTRAINT).

## Volume and assumption

PRT-A01: the largest expected tenant is a 25,000-student school group (10 campuses × 2,500). Two such tenants
(`SCALE=12.5 TENANTS=2 DAYS=180`, baseline worktree's `seed-prodlike-volume.sh`) plus the lane supplement
(`bin/seed-supplement.sql`, decision PRT-T03-D1). Pre-migration volume (`evidence/counts/pre-migration.tsv`):

| Table                                   | Rows        | Table                               | Rows                        |
| --------------------------------------- | ----------- | ----------------------------------- | --------------------------- |
| students                                | 50,000      | staff                               | 3,400                       |
| enrollments                             | 50,000      | sections / rooms                    | 1,660 / 1,660               |
| student_attendance                      | 9,000,000   | section_meetings                    | 66,400                      |
| parent_fee_invoices                     | 200,000     | library_items / copies / loans      | 120,000 / 240,000 / 300,000 |
| parent_fee_payments                     | 150,000     | report_runs                         | 40,000                      |
| grade_entries                           | 1,200,000   | transport routes / stops / vehicles | 300 / 6,000 / 300           |
| guardian households / members / custody | 50,000 each | hostels                             | 40                          |

12,830,415 rows in 267 tables; database 7.38 GB before, 7.41 GB after. Left empty because neither seed fills them and
production volume for these migrations is small: `staff_payroll_runs` (334; one row per tenant-month),
`control_plane_documents` (370; a few billing documents per tenant), consents (350 adds functions only), `audit_log_entries`.

## Commands run (in order)

1. `git worktree add --detach W/prt1217-t03-run 77728d4b…` and `W/prt1217-t03-baseline 171fbf47…`;
   `pnpm install --frozen-lockfile --filter @proctira/database` in each (scope `prt1217-t03-install-*`, 1 GiB / 50 %).
2. `docker compose -p prt1217-t03 -f bin/compose.yml up -d --wait` (postgres:16-alpine `prt1217-t03-postgres`, 2.5 GiB / 0.85 CPU,
   127.0.0.1:36400, volume `prt1217-t03-pgdata`). Secrets in `secrets/env` (0600), never printed.
3. `bootstrap-db-roles.sh` (baseline worktree) with `BOOTSTRAP_DB_NAME=proctira_t03 BOOTSTRAP_EXTENSIONS=1 BOOTSTRAP_PIN_MIGRATOR_ATTRIBUTES=1`,
   as the `restore-drill-volume` job does → `evidence/bootstrap.log` (migrator NOSUPERUSER NOBYPASSRLS).
4. `run-target-database-migrations.sh` from the baseline worktree as the migrator: 001 → 333, 223 files, PASS in 210 s → `evidence/migrate-baseline-001-333.log`.
5. `SCALE=12.5 TENANTS=2 DAYS=180 seed-prodlike-volume.sh` (baseline worktree, scope `prt1217-t03-seed` 256 MiB / 15 %):
   8,463 s (tenant 1 7,718 s, tenant 2 723 s), exit 0, includes ANALYZE → `evidence/seed.log`.
6. `bin/phase-supplement.sh`: counts, `bin/seed-supplement.sql` per tenant as the migrator with `app.tenant_id` bound, ANALYZE,
   `bin/counts.sh pre-migration` → `evidence/seed-supplement.log`. An earlier foreground attempt that the tool timeout
   had detached was still running and supplemented both tenants; the phase script's tenant-2 transaction then hit
   `staff_tenant_id_identity_number_key` and rolled back whole. Final counts show each tenant supplemented exactly once;
   the first count file is named `after-seed-and-tenant1-supplement.tsv` for that reason.
7. `bin/phase-migrate.sh` (scope `prt1217-t03-migrate`): `bin/probe-sampler.mjs` on (sampler + 14 `proctira_app` probes on
   tenant 1, 100 ms), 30 s idle baseline, `bin/migrate-one-by-one.sh` (the RUN worktree's `tools/scripts/apply-sql.sh`,
   `APPLY_SEEDS=0 APPLY_STRICT_FKS=1 NODE_ENV=production`, default timeouts, staging `APPLY_SQL_DIR` of symlinks:
   all ≤ 333 files plus one new file per invocation; counts after each), 15 s tail, probe off, then the full
   `run-target-database-migrations.sh` from the RUN worktree (no-op apply, `applied=0 ledger_skipped=241`,
   check-force-rls PASS 265 tables) and `counts.sh post-migration`.
8. `bin/analyze.mjs` → `evidence/analysis.{json,md}`; `bin/phases.mjs` → `evidence/phases.json`;
   `bin/explain-369.sh` → `evidence/explain-369.txt`.
9. Cleanup: `docker compose -p prt1217-t03 down -v` (see "Cleanup" below).

## Deviations and environment notes

- Host disk reached 2.3 GB free at 09:47 UTC (other workloads grew ~40 GB; T3's volume was 11 GB: 6.7 GB data + 4.1 GB WAL).
  T3 lowered `max_wal_size` 4 GB → 1 GB and recreated only its container with data kept (decision PRT-T03-D4), then waited
  on the guard. This happened before the measured phase and does not change the measurements.
- Per-migration apply uses the production `apply-sql.sh` unmodified, run once per new file over a staging directory, so
  each invocation also re-checks the ledger of the earlier files (~120 s fixed overhead). A production deploy runs all 18
  in one invocation (overhead once, ≈ 80 s).
- Probe writes are `UPDATE <t> SET <col> = <col> WHERE id = $1` inside BEGIN/ROLLBACK (row counts unchanged);
  `audit_log_entries` (append-only for the app) uses `LOCK TABLE … IN ROW EXCLUSIVE MODE`, the lock an INSERT takes (decision PRT-T03-D3).
- DB is capped at 0.85 CPU; durations are pessimistic for production hardware.

## Cleanup

2026-12-19T18:10Z: `docker compose -p prt1217-t03 -f bin/compose.yml down -v` removed container `prt1217-t03-postgres`,
volume `prt1217-t03-pgdata` and network `prt1217-t03_default`. Verified afterwards: 0 `prt1217-t03*` containers, 0 volumes,
no listener on 127.0.0.1:36400, 0 `prt1217-t03-*` systemd units; host free disk 56 GB → 66 GB. Kept for the teardown step:
detached worktrees `W/prt1217-t03-run` and `W/prt1217-t03-baseline` (with `@proctira/database` node_modules) and
`secrets/env` (deleted at teardown, plan §9). Raw evidence (56 MB) stays under `evidence/`.

## Fix re-check (CODE step, PRT-T03-1)

Branch `fix/prt1217-t03-force-lift-scan-gate` (from origin/main `6663bcb24`). 369 is checksum-locked and already
applied on UAT, so it is not edited, and its lock is unchanged by design. The fix stops the pattern in new files
and documents the pre-369 upgrade window:

- `tools/scripts/check-migration-timeouts.mjs`: new hazard `scan_under_force_lift`. It applies to `db/sql` files after
  `383_workflow_instance_one_active_uidx.sql` and flags any non-catalog relation read between a FORCE RLS lift and its
  restore. The fix is the safe pattern or a maintenance-window waiver. The waiver baseline and the existing waivers
  are unchanged.
- `db/README.md`, `docs/operations/migration-deploy-procedure.md`: safe pattern (read under `app.platform_admin` or
  `app.tenant_id`, lift only around VALIDATE) and the pre-369 upgrade window (≥ 43.6 s measured, ≈ 220 s at 5×).

| Leg                                                                                    | Before the source change                                                    | After                                                                                 |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Gate on a post-cutoff copy of 369                                                      | `evaluateDdlHazards` ok = true, 0 findings; new tests fail (missing export) | ok = false, `scan_under_force_lift` on the copy; the grandfathered 369 is not flagged |
| `node --test check-migration-timeouts.test.mjs migration-lock-recovery-drill.test.mjs` | fail                                                                        | 51 tests, 50 pass, 0 fail, 1 skipped (live drill, `DATABASE_URL` unset)               |
| Repo live gate `node tools/scripts/check-migration-timeouts.mjs`                       | PASS                                                                        | PASS (167 post-baseline files enforced)                                               |

Calibration on the existing corpus: 65 `db/sql` files lift FORCE. The new rule would flag 45 of them, including
369, 377 and 380-383, which are all grandfathered. The other 20 lift only around VALIDATE CONSTRAINT with catalog
reads (for example 230 and 364), and the rule does not flag them.
Evidence: `fix/failing-first.txt`, `fix/post-fix.txt`.
