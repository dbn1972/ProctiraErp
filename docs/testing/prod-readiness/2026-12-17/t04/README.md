# T4 disaster recovery (2026-12-18 to 2026-12-29)

Lane evidence from the production-readiness test program (workflow wf_651283c316c797a3).
The RUN step measured point-in-time recovery, the encrypted offsite restore from MinIO,
and pod and node loss on the scratch kind cluster `prt1217`, at `SCALE=1 TENANTS=5`
(1.47 GB). The product had no PITR configuration (PRT-T04-1). The PITR legs therefore
ran on a lane prototype with the settings this PR ships.

| File                                                 | Content                                                                                                              |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `results.md`                                         | Targets, measured RTO/RPO per leg, verdicts, commands, assumptions; "After the fix" re-runs at the end               |
| `defects.md`                                         | PRT-T04-1 (no PITR), PRT-T04-2 (socket healthcheck), PRT-T04-3 (300 s node-loss toleration)                          |
| `owner-items.md`                                     | O1-O7 (managed PITR, real offsite bucket, age identity custody, RTO per mode, cut-over order, node rules)            |
| `evidence/P1.json` ... `evidence/P5.json`            | Per-leg summaries: P1 PITR to latest, P2 offsite logical restore, P3 pod loss, P4 node loss, P5 PITR to T            |
| `evidence/p1-restore.txt`, `evidence/p5-restore.txt` | Restore timings (staging, promotion)                                                                                 |
| `evidence/p4-integrity-*.txt`                        | Primary and standby row counts and md5 after the node loss                                                           |
| `fix/failing-first-pitr-compose.txt`                 | The new compose contract against origin/main (FAIL: no WAL archiving, socket healthcheck) and this branch            |
| `fix/hc-race-cpu02.txt`, `fix/hc-probe-window.txt`   | PRT-T04-2 before/after: origin/main compose 3 of 3 rounds refused TCP after "healthy", this branch 0 of 3            |
| `fix/pitr-drill-run1/`, `fix/pitr-drill-volume/`     | `tools/scripts/pitr-drill.sh` on this branch: 20,000 and 5,000,000 rows, restore to T and to latest                  |
| `fix/rdrill/`                                        | Evidence-pack refresh: `restore-drill.sh` full-db locally + encrypted offsite round trip through MinIO (Object Lock) |
| `tooling/`                                           | Lane scripts as run. They source `lib.sh` (host paths; secrets come from a 0700 folder that is not committed)        |

The PRT-T04-3 fix (production tolerations) and its evidence are in the separate Helm PR
`fix/prt1217-t04-node-tolerations`.

Raw probe and sampler output (7 MB) stays in the lane folder
`.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t04-disaster-recovery/evidence/`.
Paths in `results.md` such as `L/evidence/probe-p1.jsonl` point there.
