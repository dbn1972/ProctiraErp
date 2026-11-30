# Disaster recovery plan

**Owner:** platform / SRE (incident commander during an event). **Targets:** RPO/RTO per
deployment mode come from [`docs/BACKUP_RESTORE.md` §2](../BACKUP_RESTORE.md#2-rporto-targets-by-deployment-mode)
and are not redefined here. **Procedures:** [restore runbook](../runbooks/restore.md),
[release runbook](../runbooks/release.md), [incident response](../runbooks/incident-response.md),
[backup and PITR policy](./backup-and-pitr-policy.md).

Every scenario starts by opening an incident (SEV1 unless stated) and naming an incident
commander. Measured restore figures from the release rehearsal (2026-11-30): RTO 68.3 s, RPO
79.3 s on a production-like dump of 77.1 MB (Keycloak sign-in back after 95.5 s in the
single-node posture); t08 measured 23.0 s / 24.1 s on a ~5 MB dump.

## Scenario 1 — Database loss (primary destroyed or corrupted)

|        |                                                                                                    |
| ------ | -------------------------------------------------------------------------------------------------- |
| Owner  | platform on-call → data lead                                                                       |
| Target | RPO: last successful dump (≤ 24 h; ≤ 5 min once managed PITR is enabled). RTO: §2.1 / §2.2 targets |
| Detect | `ServiceDown`, gateway `/health/ready` 503, `DrCronJobFailed` (for the backup side)                |

1. Stop writers: scale the gateway and workers to 0
   (`kubectl -n proctira-production scale deploy -l app.kubernetes.io/part-of=proctira-platform --replicas=0`
   and each `proctira-<svc>` Deployment), or `docker compose stop api-gateway etl-worker exam-document-worker`.
2. Managed PITR available: restore to a new instance at the chosen time (owner console/CLI),
   then go to step 5.
3. Otherwise pick the newest verified dump (offsite `s3://…/logical/` or the backups PVC),
   provision an empty Postgres with the bootstrap roles (`bash tools/scripts/bootstrap-db-roles.sh`).
4. Restore as the migrator: `RESTORE_AS_ROLE=proctira RESTORE_CONFIRM_DB=proctira bash tools/scripts/pg-restore.sh <artifact>`,
   then `bash tools/scripts/run-target-database-migrations.sh` (must PASS as a no-op).
   Single-node posture: also restore the `keycloak` database and recreate `proctira_backup`
   (`docs/runbooks/restore.md` §5b).
5. Point the runtime secret at the new database, scale back up, verify (§Verification).
6. Announce the data-loss window (dump time → incident start); reconcile from
   `audit_log_entries` where possible.

## Scenario 2 — Region loss

|              |                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner        | platform lead + owner (account/DNS)                                                                                                                       |
| Target       | RTO: §2.2.1 planning target applies only with a provisioned second region; otherwise §2.2 (operator-dependent). RPO: last copy replicated to `ap-south-2` |
| Precondition | owner inputs: cross-region bucket and replication, a second-region cluster or account, DNS control                                                        |

1. Declare region loss (provider status + our probes from outside the region).
2. Provision the cluster in the recovery region (Terraform/eksctl owned by the owner account).
3. Install the platform with the same charts: release workflow → `deploy.yml` with the
   recovery cluster's `KUBECONFIG` environment (a dedicated GitHub Environment).
4. Restore the database from the replicated offsite copy (Scenario 1 steps 3–4) or promote
   a cross-region read replica if the owner runs one.
5. Restore object storage from the replicated bucket (`BACKUP_RESTORE.md` §6.3).
6. Switch DNS (owner input) and verify.

## Scenario 3 — Bad migration (schema or data damaged by a release)

|        |                                                                       |
| ------ | --------------------------------------------------------------------- |
| Owner  | release owner + data lead                                             |
| Target | stop the damage within 15 min; data restored to the pre-deploy backup |

1. Stop the rollout if still running (cancel the Deploy run; `--atomic` rolls back the
   Helm release on failure).
2. Roll back the images (`rollback.yml`, revision `0`) — the schema stays (forward-only).
3. If data is wrong or lost: restore the `predeploy-backup` artifact named in the Deploy
   run summary into a **new** database, compare, then either switch or copy back the affected
   rows ([database-migration-rollback §4](../runbooks/database-migration-rollback.md)).
4. Fix forward with a new migration; never edit the shipped file.

## Scenario 4 — Ransomware or credential compromise

|        |                                                                                                                                           |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Owner  | security lead (incident commander) + DPO                                                                                                  |
| Target | contain within 1 h; restore from a clean backup per §2 targets; DPDP/CERT-In clocks per [breach procedure](./dpdp-breach-notification.md) |

1. Contain: revoke the compromised credentials (cloud IAM keys, GitHub tokens,
   `KUBECONFIG`, database passwords), block egress, isolate nodes. Preserve evidence first
   (breach procedure §4).
2. Treat it as a personal data breach until proven otherwise (loss of availability counts).
3. Rotate every secret (PR (a)'s `docs/runbooks/secret-rotation.md`): JWT/COOKIE secrets,
   DB roles, Keycloak client secrets, provider keys, age identity if exposed.
4. Rebuild from known-good images: deploy by signed digest only (`deploy.yml` runs
   `cosign verify`); never reuse running nodes.
5. Restore data from a backup taken **before** the compromise. Object Lock (GOVERNANCE then
   COMPLIANCE) prevents an attacker deleting offsite copies within the retention window.
6. Verify the audit hash chain for each tenant before reopening.

## Scenario 5 — Object storage loss

|        |                                                                        |
| ------ | ---------------------------------------------------------------------- |
| Owner  | platform on-call                                                       |
| Target | RPO: replication lag of the backup bucket; RTO: hours (size-dependent) |

1. Confirm scope (bucket deleted, objects deleted, region outage).
2. Versioned bucket: restore deleted versions. Otherwise sync back from the replica
   (`BACKUP_RESTORE.md` §6.3).
3. Uploaded documents that were never replicated are lost; list affected records
   (rows referencing missing object keys) and tell the schools.

## Verification after any recovery

- `curl -fsS https://<api-host>/health/ready` is 200 on every gateway pod.
- `bash tools/scripts/assert-runtime-database-role.sh` passes against the runtime URL.
- `node tools/scripts/check-force-rls.mjs --live` and
  `node tools/scripts/check-strict-tenant-fks.mjs --live --require-live` pass against the restored database.
- Row counts for tenants/institutions/students match the backup's manifest.
- A login and one marked write per school succeed; the next scheduled `pg-backup` succeeds.

## Exercises

| Exercise                                                  | Frequency                             | Evidence                                    |
| --------------------------------------------------------- | ------------------------------------- | ------------------------------------------- |
| `restore-drill.yml` (demo data)                           | weekly                                | workflow artifact `restore-drill`           |
| `restore-drill.yml` `restore-drill-volume`                | weekly                                | artifact with timings and row parity        |
| Release rehearsal (`tools/scripts/prod-rehearsal/run.sh`) | before go-live and each major upgrade | [release-rehearsal](./release-rehearsal.md) |
| Tabletop for Scenario 4 + breach notice                   | twice a year                          | postmortem-style notes                      |
