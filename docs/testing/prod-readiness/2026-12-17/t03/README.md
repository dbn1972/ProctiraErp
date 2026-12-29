# T3 migration rehearsal at production scale (2026-12-18)

Lane evidence from the production-readiness test program (workflow wf_651283c316c797a3).
Migrations 334, 350 and 360-375 were applied one file at a time, from a 333 baseline
(`171fbf47`) to schema top 375 (`77728d4b`). The database held 2 tenants × 25,000 students
(`SCALE=12.5 TENANTS=2 DAYS=180`, 12.8 M rows). A 100 ms lock sampler and per-table
`proctira_app` probes ran throughout.

| File                                                     | Content                                                                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `results.md`                                             | Verdicts, per-migration duration and lock table, assumptions, commands                                                      |
| `defects.md`                                             | PRT-T03-1: the 369 FORCE-RLS lift blocks reads for 43.6 s                                                                   |
| `owner-items.md`                                         | Owner items raised by T3                                                                                                    |
| `evidence/analysis.md`, `evidence/analysis.json`         | Per-migration lock and probe summary                                                                                        |
| `evidence/explain-369.txt`                               | EXPLAIN ANALYZE of the 369 preflight self-join                                                                              |
| `evidence/migrate-windows.jsonl`, `evidence/phases.json` | Per-file apply windows and phase timings                                                                                    |
| `evidence/counts/*.tsv`                                  | Row counts per table before and after the migrations                                                                        |
| `tooling/`                                               | The lane scripts as run. They source the lane's `env.sh` (host paths, secrets read from a 0600 file that is not committed). |

Paths in `results.md` such as `evidence/run/locks.jsonl` and `evidence/run/probe.jsonl` point to the raw
sampler output (56 MB) in the lane folder. That output is not copied here.

The fix for PRT-T03-1 is the `scan_under_force_lift` rule in `tools/scripts/check-migration-timeouts.mjs`,
plus the pre-369 upgrade note in `docs/operations/migration-deploy-procedure.md`.
