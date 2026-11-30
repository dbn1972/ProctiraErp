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

Fill this table from `R3.json`, `R4.json`, `R5.json` and `R6.json` after each run, and keep the
previous row when a run replaces it.

| Item                                              | 2026-11-30 run                                                         | Next run |
| ------------------------------------------------- | ---------------------------------------------------------------------- | -------- |
| Branch head / N-1 / N                             | `e95173070`…`14b248791` / `5e6d9713c9b5` / `17217194dd96`              | `<sha>`  |
| Chart                                             | main before PR (a) (last chart commit `2a3a36d8656c`)                  | `<sha>`  |
| Mechanism                                         | kind (Kubernetes 1.32.2, one node) + compose datastores                |          |
| Data volume                                       | 5 tenants × 2,000 students, 1.8 M attendance rows, 40,000 invoices     |          |
| Migrations 320-331 while N-1 served               | about 12.0 s, 0 lock-timeout hits                                      |          |
| Upgrade N-1 → N downtime (R3)                     | **251 ms** (2 of 1,671 probe requests failed, 0 failed writes)         |          |
| Rollback downtime (R4, `helm rollback` and tag)   | **253 ms** (7 of 1,470 requests failed)                                |          |
| RTO (database destroyed → service accepts writes) | **68.3 s**                                                             |          |
| RPO                                               | **79.3 s** (60 s of writes after the dump by design + the 19.0 s dump) |          |
| Dump size / restore step                          | 77.1 MB age dump / 62.6 s (restore as migrator, grants, no-op migrate) |          |
| Identity provider back (single-node Keycloak)     | 95.5 s after the loss                                                  |          |
| k6 smoke (5 VUs × 60 s)                           | p95 173.4 ms, 312 checks passed, 0 failed                              |          |
| Steady probe (11 min)                             | 8,031 requests, 0 errors                                               |          |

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
