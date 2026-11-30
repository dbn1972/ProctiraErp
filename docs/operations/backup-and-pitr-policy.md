# Backup and point-in-time recovery (PITR) policy

**Owner:** platform / data. **Approver:** the owner (retention economics, bucket,
managed database account). **Targets** (RPO/RTO per deployment mode) are defined
once in [`docs/BACKUP_RESTORE.md` §2](../BACKUP_RESTORE.md#2-rporto-targets-by-deployment-mode)
and are not repeated with different numbers here.

## 1. What is backed up, how often, kept how long

| Layer                            | Mechanism (in the repo)                                                                                                               | Frequency                                | Retention                                                         | Status                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------- | ---------------------------------- |
| Logical dump (primary copy)      | `proctira-platform` `*-pg-backup` CronJob → `bash tools/scripts/pg-backup.sh` (BYPASSRLS backup role, §3.5)                           | daily `0 2 * * *` (`dr.backup.schedule`) | PVC: `dr.backup.retentionDays` (production **35**, gate floor 35) | implemented                        |
| Pre-deploy dump                  | `deploy.yml` `predeploy-backup` → `bash tools/scripts/predeploy-backup.sh` (Job from the same CronJob)                                | every deploy                             | same as daily (same PVC + offsite prefix)                         | implemented (PRC-M258)             |
| Encryption at rest               | age recipient (`BACKUP_AGE_RECIPIENT`); production requires `dr.backup.encrypt.enabled`                                               | every dump                               | —                                                                 | implemented, gate-enforced         |
| Offsite second copy              | one `s3api put-object` to `dr.backup.offsite.uri` with SSE + Object Lock, read back (> 5 GiB: `s3 cp --sse` + `put-object-retention`) | every dump                               | Object Lock `retainDays` ≥ 35, independent of PVC prune           | implemented; bucket is owner input |
| Object Lock mode                 | GOVERNANCE until `dr.backup.offsite.objectLock.governanceUntil` (go-live + 30 days), COMPLIANCE after (DECISION_REGISTER ## 41)       | per object                               | —                                                                 | implemented; date is owner input   |
| Decrypt verification             | `BACKUP_VERIFY_DECRYPT=1` in `pg-backup.sh` (full age MAC check + pg_dump magic) where the identity is held                           | restore drill, operator hosts            | —                                                                 | implemented (PRC-L383)             |
| Managed PITR (production target) | RDS/Aurora automated backups + PITR in the owner's AWS account                                                                        | continuous (WAL)                         | 35 days (`BackupRetentionPeriod`)                                 | **owner input** — not in repo      |
| Cross-region copy                | S3 replication of the offsite bucket to `ap-south-2`                                                                                  | continuous                               | same lock rules                                                   | **owner input**                    |

The production gate `bash tools/scripts/check-backup-prod-gate.sh` renders the
platform chart and fails when the rendered `pg-backup` CronJob loses
encryption, the offsite URI, Object Lock, or the 35-day floor.

## 2. RPO / RTO in practice

- **Today (logical dumps only):** RPO is the time since the last successful dump
  (≤ 24 h, or since the last deploy), RTO is the restore time of one dump at the
  production data size. The release rehearsal measures both on a production-like
  dataset (5 tenants, about 1.8 M attendance rows):
  RTO **68.3 s**, RPO **79.3 s** (77.1 MB age dump, restore step 62.6 s including grants
  and the no-op migration check; the RPO is the 60 s of writes the drill made after the dump
  plus the 19 s dump). See `.agents/tasks/ProctiraErp-prod-readiness-2026-11-29/rehearsal/evidence.md`.
- **Keycloak (single-node posture):** its database shares the Postgres, so it needs its
  own `pg-backup.sh` artifact on the same schedule (`docs/runbooks/restore.md` §5b).
- **With managed PITR:** RPO ≤ 5 min and RTO ≤ 15 min per `BACKUP_RESTORE.md` §2.3,
  only once the owner enables RDS/Aurora PITR. Logical dumps stay on as the
  second, provider-independent copy.

## 3. Owner inputs

| Item                               | Where it plugs in                                                                                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backup bucket (PRC-M624)           | `infrastructure/helm/proctira-platform/values-production.yaml` → `dr.backup.offsite.uri`                                                                              |
| Go-live date (Object Lock switch)  | same file → `dr.backup.offsite.objectLock.governanceUntil` (`YYYY-MM-DD`, go-live + 30 days)                                                                          |
| Cross-region bucket (`ap-south-2`) | `CROSS_REGION_BUCKET` placeholder below; S3 replication rule in the owner account                                                                                     |
| RDS PITR retention                 | `RDS_BACKUP_RETENTION_DAYS` placeholder below (recommend 35)                                                                                                          |
| Bucket default retention           | `aws s3api put-object-lock-configuration --bucket <BUCKET>` with `ObjectLockEnabled=Enabled`, default rule GOVERNANCE ≥ 35 days (closes the > 5 GiB multipart window) |
| Bucket lifecycle                   | `aws s3api put-bucket-lifecycle-configuration --bucket <BUCKET>` with `infrastructure/ops/s3-object-lifecycle.json` (PR (a), PRC-M366; `docs/DEPLOYMENT_TOPOLOGY.md`) |

Placeholders (fill and commit with the owner's approval):

```text
CROSS_REGION_BUCKET=<owner: s3://...-ap-south-2/logical/>
RDS_BACKUP_RETENTION_DAYS=<owner: 35>
```

## 4. Rules

1. Backups use the dedicated BYPASSRLS read-only role (`BACKUP_RESTORE.md` §3.5),
   never the runtime role (an app-role dump of FORCE-RLS tables is empty).
2. Production dumps are encrypted before they leave the pod; plaintext needs an
   explicit `BACKUP_ALLOW_PLAINTEXT=1` and is refused in production.
3. The age identity (private key) is not stored in the cluster. It lives in the
   secrets manager and on the restore host only.
4. Every restore runs as the migrator (`RESTORE_AS_ROLE=proctira`) so the next
   release can migrate ([restore runbook](../runbooks/restore.md)).
5. A backup that was never restored is not a backup: `.github/workflows/restore-drill.yml`
   restores weekly (demo data) and at production-like volume (`restore-drill-volume`).
