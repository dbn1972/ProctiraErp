# Release and rollback rehearsal: evidence summary

The rehearsal deploys version N-1 on a throwaway production-like stack, upgrades to N under a
continuous probe, rolls back, then destroys and restores the database. The tooling is
`tools/scripts/prod-rehearsal/` (phases R0-R8 in `run.sh`). This page keeps the measured figures
in the repo; the raw phase records, probe samples and logs stay in the rehearsal evidence
directory (`REHEARSAL_DIR`) on the host that ran it.

## How to run it

```bash
export REHEARSAL_DIR=/path/outside/git/prodrehearsal   # default ~/.local/state/proctira-prodrehearsal
bash tools/scripts/prod-rehearsal/secrets.sh
bash tools/scripts/prod-rehearsal/images.sh
bash tools/scripts/prod-rehearsal/run.sh               # R0-R7; or name phases: run.sh R3 R4
bash tools/scripts/prod-rehearsal/teardown.sh          # R8
```

Isolation is fixed in `lib.sh`: compose project and kind cluster `proctira-prodrehearsal`,
namespace `proctira-production`, host ports 127.0.0.1:35500-35699. The scripts refuse other
projects and the protected container list.

## Latest run

Fill this table from `R2.json`, `R3.json`, `R4.json`, `R5.json` and `R6.json` after each run,
and keep the previous column when a run replaces it. A partial re-run repeats only the phases a
change affects (plus the phases they need) and says which figures it kept.

The 2026-12-01 run re-ran R0-R4 after the review fixes to the offsite upload (single
`put-object` with Object Lock, R2) and the image-tag rollback verify (R4, plus the real
`rollback.yml` step on the cluster). R5 and R6 were not repeated: `pg-backup.sh`,
`pg-restore.sh` and `run-target-database-migrations.sh` did not change, and R5 makes no offsite
copy, so their 2026-11-30 figures stand. R1 and R3 ran again because R2 and R4 need their state.

| Item                                              | 2026-11-30 run                                                         | 2026-12-01 run (R0-R4)                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Branch head / N-1 / N                             | `e95173070`…`14b248791` / `5e6d9713c9b5` / `17217194dd96`              | `b1a99a8ce` / `5e6d9713c9b5` / `ed44e5d5dafc` (origin/main)                                                           |
| Chart                                             | main before PR (a) (last chart commit `2a3a36d8656c`)                  | main after PR (a) #832 (`324e6a06c`): preStop drain, `/api/ready` web readiness                                       |
| Mechanism                                         | kind (Kubernetes 1.32.2, one node) + compose datastores                | same                                                                                                                  |
| Data volume                                       | 5 tenants × 2,000 students, 1.8 M attendance rows, 40,000 invoices     | same seed                                                                                                             |
| Pre-deploy backup (R2, `predeploy-backup.sh`)     | 30.4 s, 75.8 MB; offsite failed until the D1 fix                       | 30.5 s, 75.7 MB; offsite in one `put-object`, GOVERNANCE retention read back                                          |
| Migrations while N-1 served                       | 320-331: about 12.0 s, 0 lock-timeout hits                             | 320-333 (14 files): about 10.1 s, 0 lock-timeout hits, 223 verified                                                   |
| Upgrade N-1 → N downtime (R3)                     | **251 ms** (2 of 1,671 probe requests failed, 0 failed writes)         | **250 ms** (1 of 1,497 requests failed: one readiness connection error; 0 failed lists or writes); upgrade about 37 s |
| Rollback downtime (R4, `helm rollback` and tag)   | **253 ms** (7 of 1,470 requests failed)                                | **0 ms** (0 of 1,641 requests failed); `helm rollback` 47.2 s, image-tag rollback 25.0 s                              |
| `rollback.yml` image-tag step on the cluster      | not run                                                                | failed `cosign verify`: exit 1, no new revision; passing: digest rollout 12.6 s, 0 of 630 requests failed             |
| RTO (database destroyed → service accepts writes) | **68.3 s**                                                             | kept (R5 not re-run)                                                                                                  |
| RPO                                               | **79.3 s** (60 s of writes after the dump by design + the 19.0 s dump) | kept                                                                                                                  |
| Dump size / restore step                          | 77.1 MB age dump / 62.6 s (restore as migrator, grants, no-op migrate) | kept                                                                                                                  |
| Identity provider back (single-node Keycloak)     | 95.5 s after the loss                                                  | kept                                                                                                                  |
| k6 smoke (5 VUs × 60 s)                           | p95 173.4 ms, 312 checks passed, 0 failed                              | kept (R6 not re-run)                                                                                                  |
| Steady probe (11 min)                             | 8,031 requests, 0 errors                                               | kept                                                                                                                  |

Targets are in [`docs/BACKUP_RESTORE.md` §2](../BACKUP_RESTORE.md#2-rporto-targets-by-deployment-mode);
the production RPO is the time since the last successful dump, not the drill figure.

Not covered by the 2026-11-30 run: ingress-nginx, a real External Secrets provider (fake store),
AWS S3 (MinIO with Object Lock stood in), application object storage, the ETL and
exam-document workers, multi-node scheduling and PDB evictions, managed PITR, TLS, and negative
NetworkPolicy tests.

## Defects the 2026-11-30 run found (fixed on the PR branch)

- `backup-crypto.sh` passed `s3api` flags to `aws s3 cp`, so every production offsite backup,
  and therefore every pre-deploy backup, failed. Offsite uploads now use one
  `aws s3api put-object` call that sets SSE and Object Lock, then read the retention back.
- The production compose overlay imported the repo realm export (dev client secret, a
  known-password admin) into production-mode Keycloak. It now imports an operator-rendered
  `KEYCLOAK_REALM_FILE`.
- Rehearsal tooling defects (kind networking, fake store, values, N pinning, probe arithmetic,
  idempotent teardown) were fixed in `tools/scripts/prod-rehearsal/`.
- Chart findings reported to the infrastructure PR at the time: the gateway needs `RABBITMQ_EXCHANGE`, the backup
  PVC versus `helm --wait` on WaitForFirstConsumer, no S3 endpoint value, backup Job pods outside
  the platform NetworkPolicy, and no `preStop` drain (the isolated failed requests in R3/R4).

## Findings of the 2026-12-01 run

- With main's chart, the N-1 web image never became ready: the chart probes `/api/ready`, and
  that route was added to `apps/web` in the same change (#832). `helm upgrade --atomic` waited
  600 s and uninstalled the release. The rehearsal now gives the N-1 web release
  `values-rehearsal-n1-web.yaml` (readiness on `/api/health`). In production the same limit hits
  an image-tag rollback of web to a tag built before #832; `helm rollback` to a revision works
  because it re-applies the stored manifest. See
  [deploy-rollback §2](../runbooks/deploy-rollback.md#2-automated-rollback-preferred).
- The review fixes held on the cluster: the pre-deploy backup locked the offsite object in the
  upload call, and the real `rollback.yml` step stopped on a failed `cosign verify` with no new
  Helm revision. The same step from `14b248791` (before the fix) rolled out on a failed verify
  and wrote "verified" to the job summary.
- With the `preStop` drain from #832, the rollbacks lost no probe requests (0 of 1,641) and the
  upgrade lost one readiness check.
