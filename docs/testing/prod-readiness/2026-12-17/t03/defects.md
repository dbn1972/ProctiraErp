# T3 defects

## PRT-T03-1: FORCE-RLS lift in migration preflights blocks reads on the lifted tables for the whole preflight (369: 43.6 s on section_meetings / sections)

- **Severity:** Medium. 369 itself has low exposure (already applied on UAT; a fresh production install runs it on an
  empty database). The pattern is the defect: any populated database upgraded across 369, and any future migration
  that lifts FORCE around an expensive scan, blocks every read of those tables for the scan's duration.
- **Evidence:** `evidence/analysis.md` (369 row), `evidence/run/locks.jsonl` (437 sightings of AccessExclusiveLock on
  `section_meetings`, `sections`, `bell_periods`, 43.622 s), `evidence/run/probe.jsonl` (`section_meetings` read
  43,650.7 ms, `sections` read 43,643.9 ms), `evidence/explain-369.txt` (preflight count 43.6 s, 110 M join-filter rows),
  `evidence/migrate/369_section_meeting_cross_bell_clash_guard.sql.log`.
- **Repro:** bootstrap + migrate 001 → 333 (171fbf47), seed `SCALE=12.5 TENANTS=2 DAYS=180` + `bin/seed-supplement.sql`
  (33,200 section meetings per tenant), start `bin/probe-sampler.mjs`, apply 334 … 368, then apply 369 with
  `tools/scripts/apply-sql.sh`. Reads of `section_meetings` / `sections` as `proctira_app` wait until 369 commits.
- **Cause:** 369 is a single per-file transaction. `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` takes AccessExclusiveLock
  and holds it to commit, and the preflight between lift and restore is a quadratic self-join
  (`section_meetings a JOIN section_meetings b ON tenant_id, day_of_week`). The W1-DATA-17 DDL hazard gate
  (`tools/scripts/check-migration-timeouts.mjs`) treats a FORCE lift as required around VALIDATE CONSTRAINT and does not
  flag a lift around an arbitrary scan, so this passed CI.
- **Proposed fix:**
  1. Do not edit 369 (checksum-locked and applied on UAT; `apply-sql.sh` refuses a checksum change for numbered files).
     Record a runbook note: upgrading a populated pre-369 database needs a window of at least the measured lock
     (≈ 44 s at 2 × 25,000 students, ≈ 220 s projected at 5×) or timetable traffic paused.
  2. For new migrations, read preflight counts under `set_config('app.platform_admin', '1', true)` (the 263/370 pattern,
     AccessShareLock only, FORCE never lifted) and lift FORCE only around VALIDATE CONSTRAINT.
  3. Extend the DDL hazard gate with a failing-first test: flag a `NO FORCE ROW LEVEL SECURITY` lift whose lifted span
     contains a SELECT over tenant tables other than the VALIDATE pattern, in files after a new baseline cutoff (existing
     files grandfathered, no waiver widening). This is not an evidence-pack checker.
     A lock-safe forward migration in the T3 range 392-394 cannot help: the lock happens inside 369 itself.
- **Review lenses:** db.
