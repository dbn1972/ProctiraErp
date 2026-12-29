# Backup & Restore Guide

> ProctiraERP Unified Platform — Backup Strategy, RPO/RTO Targets, and Restore Procedures
>
> This document covers backup and restore for all deployment modes:
> Docker Compose, Kubernetes (Helm), and managed cloud services.

---

## 1. Overview

ProctiraERP stores data across multiple systems that must be backed up in coordination:

| Data Store                | Contents                                            | Criticality     |
| ------------------------- | --------------------------------------------------- | --------------- |
| PostgreSQL                | All application data, tenant configs, user accounts | Critical        |
| Object Storage (S3/MinIO) | File uploads, attachments, documents                | Critical        |
| Redis                     | Session cache, rate-limit counters                  | Low (ephemeral) |
| Message Queue             | In-flight messages                                  | Low (transient) |
| Configuration             | Environment variables, secrets                      | Critical        |

### 1.1 Honesty gate (W1-OPS-10)

Distinguish **implemented by default executable manifests** from **aspirational / operator-owned** targets:

| Capability                  | Default Helm chart / scripts on tip                                                                       | Notes                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Logical `pg_dump` CronJob   | **Implemented** (`dr.backup.schedule`, default daily `0 2 * * *`)                                         | See `infrastructure/helm/proctira-platform`                                            |
| On-volume retention pruning | **Implemented** (`dr.backup.retentionDays`, default **30**)                                               | PVC copy is not offsite by itself                                                      |
| Age/GPG encryption at rest  | **Required in production** (`dr.backup.encrypt.enabled`; sandbox optional)                                | Fail-closed via Helm + `check-backup-prod-gate.sh`                                     |
| Second-copy / offsite push  | **Required in production** (`dr.backup.offsite.*` + documented `s3://` URI)                               | PVC prune does **not** delete offsite objects                                          |
| Continuous WAL archiving    | **Single-node compose: implemented** (production overlay, PRT-T04-1). Helm chart: not included            | `archive_timeout=60s` + `wal-shipper` (§3.3). Kubernetes: managed Postgres PITR (§2.3) |
| PITR ≤ 5 minutes RPO        | **Single-node compose: implemented** (`pg-basebackup.sh`, `pg-pitr-restore.sh`). Helm chart: not included | Drill figures in §2.1. Kubernetes: provider PITR                                       |
| Immutable/WORM object-lock  | **Expressed in production values** (`offsite.objectLock.mode` + `retainDays`)                             | Bucket must be created with Object Lock; live vault **not** tip-proven                 |
| Automated HA failover       | **Not in default chart**                                                                                  | Platform/provider concern                                                              |

Treat §2.2–2.3 aspirational rows as planning targets unless the matching control plane is actually provisioned.

---

## 2. RPO/RTO Targets by Deployment Mode

### 2.1 Single-Node (Docker Compose) — default executable posture

| Metric                             | Target             | Strategy                                       |
| ---------------------------------- | ------------------ | ---------------------------------------------- |
| **RPO** (Recovery Point Objective) | ≤ 24 hours         | Daily automated logical backups                |
| **RTO** (Recovery Time Objective)  | ≤ 4 hours          | Restore from backup + redeploy                 |
| Backup Frequency                   | Daily at 02:00 UTC | Cron / compose job                             |
| Retention                          | 30 days            | Local volume; enable offsite for a second copy |

With the production overlay's PITR (PRT-T04-1, §3.2-3.3, runbook
[`docs/runbooks/restore.md` §7](./runbooks/restore.md#7-point-in-time-recovery-single-node-compose)):

| Metric  | Target                                                     | Measured (T4 drills, prod-readiness 2026-12-17)                                                                                         |
| ------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **RPO** | ≤ 5 minutes (writes after the last shipped WAL segment)    | 47.4 s with `archive_timeout=60s`, after a host loss that also took the local WAL archive                                               |
| **RTO** | ≤ 30 minutes (loss → restored, promoted, accepting writes) | 156 s at 1.47 GB (base fetch + decrypt 145 s); extrapolated 12-17 min at 7.38 GB on 0.2 CPU. Restore to a time T exact (220/220, 0/776) |

Those legs ran the same Postgres settings with lane copies of the scripts. The shipped scripts and
settings (`tools/scripts/pitr-drill.sh`, also run by `restore-drill.yml`) restored 5,000,000 rows to a
time T in 59.4 s and to latest in 61.9 s (0.5 CPU per container; base backup 185 MB encrypted), with
no row after T. The shipper moved 9.1 WAL segments a minute (146 MB of WAL a minute) at 0.5 CPU, so
the 5-minute RPO holds only while writes produce less WAL than that; a bulk import or a large
migration builds a backlog (the drill's 1.9 GB bulk load took 13 minutes to drain).
Lane evidence: `docs/testing/prod-readiness/2026-12-17/t04/`.

### 2.2 Kubernetes (Helm) — what the chart implements today

| Metric           | Default chart reality                     | Strategy on tip                                 |
| ---------------- | ----------------------------------------- | ----------------------------------------------- |
| **RPO**          | ≤ 24 hours (daily dump)                   | `dr.backup` CronJob logical dump                |
| **RTO**          | Operator-dependent (manual restore drill) | Restore runbook + PVC/object artifact           |
| Backup Frequency | Daily (`0 2 * * *` default)               | Helm CronJob                                    |
| Retention        | 30 days default                           | `dr.backup.retentionDays`; optional offsite URI |

#### 2.2.1 Kubernetes target architecture (not default chart)

| Metric           | Planning target                   | Requires outside default chart                                  |
| ---------------- | --------------------------------- | --------------------------------------------------------------- |
| **RPO**          | ≤ 1 hour                          | Continuous WAL archiving + base backups                         |
| **RTO**          | ≤ 30 minutes                      | Automated failover tooling (e.g. Velero + HA Postgres operator) |
| Backup Frequency | Continuous WAL + hourly snapshots | Operator-managed WAL archive + snapshot tool                    |
| Retention        | 90 days                           | Object-storage lifecycle policies                               |

### 2.3 Managed Cloud (RDS/Aurora + S3) — provider-owned target

| Metric           | Target (when using managed PITR)                     | Strategy                               |
| ---------------- | ---------------------------------------------------- | -------------------------------------- |
| **RPO**          | ≤ 5 minutes (provider PITR window)                   | Cloud continuous backup                |
| **RTO**          | ≤ 15 minutes (typical provider failover)             | Automated failover + replica promotion |
| Backup Frequency | Continuous                                           | AWS/GCP managed                        |
| Retention        | Provider default (often ~35 days) + manual snapshots | Cloud provider                         |

These managed-cloud numbers apply only when the deployment actually uses RDS/Aurora (or equivalent) PITR — they are **not** implied by the in-cluster Helm CronJob alone.

---

## 3. PostgreSQL Backup

### 3.1 Logical Backup (pg_dump)

Best for: single-node deployments, small-to-medium databases (< 50 GB).

```bash
# Full database backup
pg_dump \
  --host="${POSTGRES_HOST}" \
  --port="${POSTGRES_PORT}" \
  --username="${POSTGRES_USER}" \
  --dbname="${POSTGRES_DB}" \
  --format=custom \
  --compress=9 \
  --file="backup-$(date +%Y%m%d-%H%M%S).dump"

# Backup specific tenant schema (if using schema-per-tenant)
pg_dump \
  --host="${POSTGRES_HOST}" \
  --username="${POSTGRES_USER}" \
  --dbname="${POSTGRES_DB}" \
  --schema="tenant_${TENANT_ID}" \
  --format=custom \
  --file="tenant-${TENANT_ID}-$(date +%Y%m%d).dump"
```

### 3.2 Physical Backup (pg_basebackup) — single-node compose (PRT-T04-1)

`tools/scripts/pg-basebackup.sh` (dr-tools image) streams `pg_basebackup -Ft -X none -z`
through `age -e` (recipient only), so the plaintext cluster image never touches disk. It
uploads `${PITR_OFFSITE_URI}/base/base-<UTC>.tar.gz.age` with one Object Lock `put-object`
(backup-crypto.sh), reads the size back and deletes the local ciphertext. The WAL is not in
the tar; it comes from the archive (§3.3). On single-node compose only the database
container may open a replication connection, so the base backup runs there and pipes into
the script (host cron, daily and after every deploy; `docs/runbooks/restore.md` §7.1).
`proctira-platform` (Kubernetes) does not schedule it: there the managed provider's PITR
applies (§2.3).

### 3.3 Continuous Archiving (WAL) — single-node compose (PRT-T04-1)

`infrastructure/docker/docker-compose.production.yml` runs Postgres with
`wal_level=replica`, `archive_mode=on`, `archive_timeout=60s` and an `archive_command` that
copies each closed segment to the `wal-archive` volume (`<name>.part`, fsync, rename, fsync
the directory, never overwrite). The `wal-shipper` service runs `tools/scripts/pg-wal-ship.sh`:
gzip + age, one `put-object` with Object Lock under `${PITR_OFFSITE_URI}/wal/`, size read
back, then the local file is deleted. A failed upload keeps the file (the local archive
buffers an offsite outage), and the healthcheck turns unhealthy 2 minutes after the last
clean pass. `check-compose-contract.mjs` fails CI when any of these settings is removed. RPO
is bounded by `archive_timeout` + the 10 s ship interval + upload time.

### 3.4 Automated Backup Script

The shipped backup script is `tools/scripts/pg-backup.sh` (pg_dump custom
format, `--no-owner`, compression 9). It refuses to run unless the connected
role can bypass row-level security (see §3.5), fails on suspiciously small
dumps, and prunes `proctira-*.dump` files older than `BACKUP_RETENTION_DAYS`.

```bash
DATABASE_URL=postgresql://proctira_backup:...@db:5432/proctira \
  BACKUP_DIR=/backups BACKUP_RETENTION_DAYS=30 \
  bash tools/scripts/pg-backup.sh
```

**Kubernetes (Helm):** the `proctira-platform` chart schedules it as a
`CronJob` (`<release>-pg-backup`, default `0 2 * * *` UTC) running the
`proctira/dr-tools` image (`infrastructure/docker/Dockerfile.dr-tools`) against
a dedicated PVC (`<release>-backups`, 50 Gi by default). A second CronJob
(`<release>-phi-retention`, Sundays 03:30) runs
`tools/scripts/phi-retention-job.mjs`. **Production** sets
`dr.phiRetention.apply=true` → `RETENTION_DRY_RUN=0` (enforces deletion).
**Staging/development** set `apply=false` → `RETENTION_DRY_RUN=1` (explicit
sandbox dry-run). Unset `apply` fails closed at `helm template` (W1-OPS-19).
Values live under `dr:` in `values.yaml` + env overlays; the CI job
`.github/workflows/helm-template.yml` asserts both CronJobs render and the
production enforce / unset-refuse gates.

**Docker Compose / bare metal:** call the same script from cron:

```cron
# /etc/cron.d/proctira-backup
0 2 * * * proctira DATABASE_URL=postgresql://proctira_backup:...@localhost:5432/proctira BACKUP_DIR=/backups/proctira BACKUP_RETENTION_DAYS=30 /opt/proctira/tools/scripts/pg-backup.sh >> /var/log/proctira-backup.log 2>&1
```

By default (sandbox / base chart) the CronJob writes only to the PVC. Production
requires encrypt + offsite + Object Lock via `dr.backup.encrypt.enabled` /
`dr.backup.offsite.*` (§3.6). Application object-storage mirroring (§4) is
separate and not scheduled by this chart.

### 3.5 Backup role (FORCE RLS)

Every tenant table has `FORCE ROW LEVEL SECURITY` (G-710). A `pg_dump` run as
the application role therefore either errors with _"query would be affected by
row-level security policy"_ or, with `--enable-row-security`, silently dumps
**zero rows**. Backups must use a role that bypasses RLS and is used for
nothing else:

```sql
CREATE ROLE proctira_backup LOGIN PASSWORD '<strong password>' BYPASSRLS;
GRANT pg_read_all_data TO proctira_backup;          -- read every table for pg_dump
-- only if the restore drill should create its scratch database:
ALTER ROLE proctira_backup CREATEDB;
```

Store its URL as `BACKUP_DATABASE_URL` (`secrets.backupDatabaseUrl` in Helm;
the CronJobs read `dr.databaseUrlSecretKey`, default `BACKUP_DATABASE_URL`).
`pg-backup.sh` exits `2` with an explanatory message when the role cannot
bypass RLS — the weekly drill asserts this.

**PHI retention uses its own role (PRC-M623).** The `<release>-phi-retention`
CronJob must not use the backup credential. It connects as
`proctira_phi_retention` (`NOSUPERUSER NOBYPASSRLS`, created by
`tools/scripts/bootstrap-db-roles.sh`, password from
`PHI_RETENTION_ROLE_PASSWORD`), binds `app.tenant_id` per tenant and is limited
by the normal tenant policies. `db/sql/312_phi_retention_role_grants.sql` and
`db/sql/318_phi_retention_column_select.sql` grant it SELECT on
`privacy_legal_holds`; column-level SELECT on `tenants (id, legal_hold)` and
`students (id, date_of_birth)` only, the columns the job reads; SELECT and
DELETE on `counselling_sessions` and `health_special_needs_assessments`; INSERT
on `audit_ingest_queue`. `db/sql/313_privacy_legal_hold_guard.sql` grants it
EXECUTE on `privacy_assert_no_legal_hold`, which the legal-hold triggers on the
PHI tables call on every DELETE (without that grant every retention DELETE
fails closed). 312 and 313 skip these grants when the role does not exist yet,
so `tools/scripts/apply-sql.sh` re-applies all of them, the EXECUTE grant
included, on every run (role-guarded, in
`tools/scripts/apply-runtime-table-privileges.sh`). If the role was created
after 312 or 313 ran, re-run `apply-sql.sh` as the migrator. Store the URL as
`PHI_RETENTION_DATABASE_URL` (`secrets.phiRetentionDatabaseUrl`; the CronJob
reads `dr.phiRetention.databaseUrlSecretKey`). Rendering fails when that key
equals `dr.databaseUrlSecretKey`, and, with a chart-managed Secret, when
`secrets.phiRetentionDatabaseUrl` is empty. With `secrets.existingSecret` the
chart cannot see the value, so the platform deploy runs
`tools/scripts/check-phi-retention-secret-key.sh` first and stops when the
Secret lacks a non-empty key. The job exits 1 when it connects as a
SUPERUSER or BYPASSRLS role.

Roles are cluster-level, so `pg_dump` does not carry `proctira_phi_retention`,
and `pg-restore.sh` restores with `--no-acl`, so the restored database has none
of the role's grants, even on the same cluster. After any `pg-restore.sh`
restore, run `tools/scripts/bootstrap-db-roles.sh` (with
`PHI_RETENTION_ROLE_PASSWORD`; needed when the cluster lacks the role) and then
`tools/scripts/apply-sql.sh` (or `tools/scripts/apply-runtime-table-privileges.sh`)
as the migrator before the retention CronJob runs; this also re-applies the
313 EXECUTE grant. Until then the job fails closed on its privilege check (a
missing EXECUTE grant is not pre-checked and fails the first DELETE with
42501). The weekly restore drill does this on the restored copy and runs the
dry-run as the retention role. Rollback: the `REVOKE` block in the 312 header,
plus removing the grants from `PHI_RETENTION_GRANTS` and
`PHI_RETENTION_FUNCTION_GRANTS` in
`tools/scripts/runtime-table-privileges-lib.mjs` so the sync does not re-add
them.

### 3.6 Encryption, offsite, immutability (W1-OPS-04)

Logical dumps are **plaintext pg_dump custom format** unless encryption is
configured. **Production** (`values-production.yaml` +
`global.environment=production`) **requires** age encryption, a documented
`s3://` offsite URI, and Object Lock floors. Sandbox/staging may leave encrypt
and offsite disabled. CI gate: `tools/scripts/check-backup-prod-gate.sh`
(also invoked from `helm-template-check.sh`).

| Control                                  | Production                                          | Sandbox          |
| ---------------------------------------- | --------------------------------------------------- | ---------------- |
| `dr.backup.encrypt.enabled`              | **true** (fail closed)                              | optional         |
| `dr.backup.offsite.enabled` + `uri`      | **true** + `s3://proctira-prod-pg-backups/logical/` | optional         |
| `offsite.objectLock.mode`                | **GOVERNANCE** or **COMPLIANCE**                    | optional / empty |
| `objectLock.retainDays`                  | **≥ `retentionDays`** (independent of PVC prune)    | optional         |
| Live vault upload / restore from offsite | **Operator evidence** — not claimed by tip alone    | N/A              |

**Encrypt with age (recommended):**

```bash
# Operator generates a keypair once; store the identity in a secret manager.
age-keygen -o backup-recipient.txt   # BACKUP_AGE_IDENTITY_FILE for restore
export BACKUP_AGE_RECIPIENT="$(age-keygen -y backup-recipient.txt)"

DATABASE_URL=postgresql://proctira_backup:...@db:5432/proctira \
  BACKUP_DIR=/backups BACKUP_RETENTION_DAYS=30 \
  BACKUP_ENCRYPT=1 BACKUP_AGE_RECIPIENT="$BACKUP_AGE_RECIPIENT" \
  bash tools/scripts/pg-backup.sh
# → /backups/proctira-YYYYMMDDTHHMMSSZ.dump.age (plaintext .dump removed)
```

**Offsite copy (S3 with SSE + Object Lock — second copy):**

```bash
export BACKUP_OFFSITE_URI="s3://proctira-prod-pg-backups/logical/"
export BACKUP_REQUIRE_OFFSITE=1
export BACKUP_S3_SSE="AES256"   # or aws:kms + BACKUP_S3_SSE_KMS_KEY_ID
export BACKUP_S3_OBJECT_LOCK_MODE=GOVERNANCE
export BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS=30
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_DEFAULT_REGION=...
# Runs after encryption; uploads the .dump.age artifact, not plaintext.
# PVC prune never deletes offsite objects (independent retention).
bash tools/scripts/pg-backup.sh
```

Create the offsite bucket **with Object Lock enabled** (AWS requires this at
bucket creation). Tip CI does **not** prove the live bucket exists or that an
upload succeeded — see `docs/audits/OPS_W1_OPS_04_COMPLETE.md` residuals.

**Kubernetes (Helm production overlay):**

```yaml
dr:
  backup:
    encrypt:
      enabled: true
    offsite:
      enabled: true
      uri: s3://proctira-prod-pg-backups/logical/
      sse: AES256
      objectLock:
        mode: GOVERNANCE
        retainDays: 30
```

Place `BACKUP_AGE_RECIPIENT` (and S3 credentials) in
`secrets.existingSecret` (`proctira-prod-secrets`). The CronJob sets
`BACKUP_ENCRYPT=1`, `BACKUP_REQUIRE_OFFSITE=1`, Object Lock env vars, and
uploads each encrypted artifact with one `aws s3api put-object` call that carries
SSE and the Object Lock mode and retain-until date, so the object is never stored
unlocked, then reads the retention back with `aws s3api get-object-retention`.
Artifacts above the 5 GiB single PutObject limit fall back to a multipart
`aws s3 cp --sse` followed by `aws s3api put-object-retention`; configure a bucket
default retention (`aws s3api put-object-lock-configuration`, mode GOVERNANCE,
≥ 35 days) so that path has no unlocked window either. The backup credential needs
`s3:PutObject`, `s3:PutObjectRetention` and `s3:GetObjectRetention`.

**Restore from encrypted artifact:**

```bash
export BACKUP_AGE_IDENTITY_FILE=/secure/backup-recipient.txt
DATABASE_URL=postgresql://proctira:...@db:5432/proctira \
  bash tools/scripts/pg-restore.sh /backups/proctira-20260913T020000Z.dump.age
```

`pg-restore.sh` decrypts `.dump.age` / `.dump.gpg` into a pipe straight into
`pg_restore` (PRC-L383): no decrypted copy is written to disk, so a killed
restore leaves no plaintext behind. One full decrypt pass into
`pg_restore --list` runs first, so a wrong identity or a damaged artifact fails
before the destructive `--clean` restore. Plaintext `.dump` files still work
for dev / legacy paths. `pg-backup.sh` refuses to dump at all when
`BACKUP_ENCRYPT=1` and the recipient is missing, empty or not a key `age`
accepts (placeholder), and removes the plaintext dump if a later step fails.

**Alternative — GPG:** set `BACKUP_GPG_RECIPIENT` instead of
`BACKUP_AGE_RECIPIENT`. Restore requires the matching private key in the
operator's gpg keyring.

---

## 4. Object Storage Backup — operator guidance

**Not scheduled by `proctira-platform` for application buckets.** The
`dr.backup.offsite` path (required in production) only uploads **Postgres dump
artifacts**. Bucket mirroring / CRR below are examples for operators who back
up application object storage separately.

### 4.1 S3 Cross-Region Replication (example)

For AWS S3 deployments, enable cross-region replication:

```json
{
  "Role": "arn:aws:iam::ACCOUNT:role/replication-role",
  "Rules": [
    {
      "Status": "Enabled",
      "Destination": {
        "Bucket": "arn:aws:s3:::proctira-backup-region2"
      }
    }
  ]
}
```

### 4.2 MinIO Mirror (Self-Hosted)

```bash
# Configure mirror target
mc alias set backup https://backup-minio.example.com ACCESS_KEY SECRET_KEY

# Mirror all buckets
mc mirror --watch minio/proctira-uploads backup/proctira-uploads
```

### 4.3 Periodic Sync

```bash
#!/bin/bash
# Sync object storage to backup location
aws s3 sync \
  "s3://${S3_BUCKET}" \
  "s3://${BACKUP_S3_BUCKET}/object-storage/" \
  --storage-class STANDARD_IA
```

---

## 5. Configuration Backup

### 5.1 Environment Variables

```bash
# Export current configuration (secrets redacted for storage)
env | grep -E "^(OPENEMIS_|POSTGRES_|REDIS_|S3_|KAFKA_|RABBITMQ_|JWT_|TENANT_)" \
  | sed 's/\(PASSWORD\|SECRET\|KEY\)=.*/\1=***REDACTED***/' \
  > config-backup-$(date +%Y%m%d).env
```

### 5.2 Kubernetes Secrets

```bash
# Backup all secrets in the proctira namespace
kubectl get secrets -n proctira -o yaml > secrets-backup.yaml

# Encrypt before storing
gpg --encrypt --recipient ops@example.com secrets-backup.yaml
```

---

## 6. Restore Procedures

> **Operational procedure:** [`docs/runbooks/restore.md`](./runbooks/restore.md) (compose and
> Kubernetes, restore **as the migrator** with `RESTORE_AS_ROLE=proctira` so the next release
> can migrate — AIT-T08-006 — verification and switch-over). Policy:
> [`docs/operations/backup-and-pitr-policy.md`](./operations/backup-and-pitr-policy.md). The raw
> commands below are reference only; a restore that leaves objects owned by the superuser
> blocks the next `prisma migrate deploy` / `apply-sql.sh`.

### 6.1 PostgreSQL Restore

```bash
# From pg_dump custom format
pg_restore \
  --host="${POSTGRES_HOST}" \
  --port="${POSTGRES_PORT}" \
  --username="${POSTGRES_USER}" \
  --dbname="${POSTGRES_DB}" \
  --clean \
  --if-exists \
  --no-owner \
  "${BACKUP_FILE}"

# From plain SQL
psql \
  --host="${POSTGRES_HOST}" \
  --username="${POSTGRES_USER}" \
  --dbname="${POSTGRES_DB}" \
  < backup.sql
```

### 6.2 Point-in-Time Recovery (PITR) — single-node compose (PRT-T04-1)

`tools/scripts/pg-pitr-restore.sh <latest|'YYYY-MM-DD HH:MM:SS[.ffffff]Z'> [base]` (dr-tools
image, on the restore host that holds the age identity) picks the newest base backup that
started before the target and decrypts it into an empty data directory. It fetches the WAL
from the base's start segment on (plus every `.history` file) into `pitr-wal/`, and writes
`restore_command`, `recovery_target_time`, `recovery_target_timeline`,
`recovery_target_action = 'promote'` and `recovery.signal`. Starting Postgres on that
directory replays to the target and promotes; recovery stops before the first transaction
that committed after the target. The whole cluster is restored (every database, including
`keycloak` on compose). Procedure: `docs/runbooks/restore.md` §7. Kubernetes with RDS/Aurora
uses the provider's restore-to-time (§2.3).

### 6.3 Object Storage Restore

```bash
# Restore from backup bucket
aws s3 sync \
  "s3://${BACKUP_S3_BUCKET}/object-storage/" \
  "s3://${S3_BUCKET}/"

# For MinIO
mc mirror backup/proctira-uploads minio/proctira-uploads
```

### 6.4 Full Platform Restore (Docker Compose)

```bash
# 1. Stop all services
docker compose down

# 2. Restore PostgreSQL data
docker compose up -d postgres
sleep 10  # Wait for PostgreSQL to start

docker exec -i proctira-erp-postgres-1 \
  pg_restore \
    --username=proctira \
    --dbname=proctira \
    --clean \
    --if-exists \
    < backup.dump

# 3. Restore object storage
docker compose up -d minio
sleep 5
mc mirror /backups/object-storage/ minio/proctira-uploads

# 4. Start all services
docker compose up -d

# 5. Verify health
npx proctira-install health
```

### 6.5 Full Platform Restore (Kubernetes) — implemented path

Velero is **not** part of `proctira-platform`. Use the logical dump on the
backups PVC (or the offsite S3 copy if enabled):

```bash
# 1. Scale down application pods
kubectl scale deployment --all --replicas=0 -n proctira

# 2. Copy / mount a dump from the backups PVC (or download from BACKUP_OFFSITE_URI)
# 3. Restore with the shipped script (decrypts .dump.age when needed)
kubectl exec -it deploy/<dr-tools-or-postgres-access> -n proctira -- \
  bash tools/scripts/pg-restore.sh /backups/proctira-YYYYMMDDTHHMMSSZ.dump.age

# 4. Scale up application pods
kubectl scale deployment --all --replicas=2 -n proctira

# 5. Verify health
kubectl exec -it deploy/api-gateway -n proctira -- \
  wget -qO- http://localhost:3000/health
```

Operators who separately install Velero may restore volumes that way; that is
outside this chart and does not change the documented RPO in §2.2.
---

## 7. Backup Verification

### 7.1 Automated Restore Testing

`.github/workflows/restore-drill.yml` runs every Sunday 04:15 UTC (and on any
change to the DR scripts, the dr-tools Dockerfile or the Helm DR templates):

1. Postgres 16 service → Prisma migrations → `db/sql` schemas + demo seeds.
2. `tools/scripts/restore-drill.sh`: `pg_dump` → recreate
   `proctira_restore_drill` → `pg_restore` → read back tenant / board /
   institution counts. The job **fails** unless the drill ran in `full-db`
   mode and the restored counts equal the source counts.
3. Negative check: a `NOBYPASSRLS` role is refused by `pg-backup.sh` (exit 2,
   no dump written).
4. Retention pruning: a 40-day-old dump is removed with
   `BACKUP_RETENTION_DAYS=30`.
5. Encrypted round-trip: ephemeral age keypair → `BACKUP_ENCRYPT=1` backup →
   `pg-restore.sh` on `.dump.age` → row parity on restored DB.
6. PHI-retention dry-run against the restored copy.
7. The `proctira/dr-tools` image is built and smoke-run (backup + retention
   plan) so the CronJob runtime is exercised, not just the runner.

Evidence (`summary.json`, logs, counts) is uploaded as the `restore-drill`
artifact (90-day retention). Run the same drill by hand:

```bash
DATABASE_URL=postgresql://proctira_backup:...@db:5432/proctira \
  ARTIFACT_DIR=/tmp/restore-drill BACKUP_DIR=/tmp/restore-drill/dumps \
  bash tools/scripts/restore-drill.sh
```

**Tip-committed evidence (P0-13 / W1-OPS-20):** GH Actions artifacts alone are
not durable in-repo proof. After a successful local or CI drill, commit a dated
pack under `docs/audits/evidence/restore-drill-YYYYMMDD.json`. Required fields
(fail closed):

| Field                                                  | Requirement                                |
| ------------------------------------------------------ | ------------------------------------------ |
| `timestamp` (or `localDrill.timestamp` / `recordedAt`) | Non-empty ISO-8601 or `YYYYMMDDTHHMMSSZ`   |
| `encryption.method`                                    | Non-empty string (e.g. `age`, `none`)      |
| `encryption.ciRoundTripProven`                         | Boolean (CI age round-trip ≠ prod at-rest) |
| `offsiteTarget.uri`                                    | String or `null`                           |
| `offsiteTarget.configured` / `exercised`               | Booleans                                   |
| `claimsProductionRestore`                              | Must be explicitly `false`                 |

Also required: mode / row counts / CI run URL / `scriptsExercised` (existing
P0-13 checks). Current pack:
[`docs/audits/evidence/restore-drill-20260912.json`](./audits/evidence/restore-drill-20260912.json)
(local `full-db` drill + cross-ref to the latest successful
[`Restore Drill`](https://github.com/dbn1972/ProctiraErp/actions/runs/34683877155)
workflow run). **Honesty:** the tip pack is **not** production or offsite
recovery proof — see
[`docs/audits/OPS_W1_OPS_20_RESTORE.md`](./audits/OPS_W1_OPS_20_RESTORE.md).
Validate without re-running Postgres:

```bash
./tools/scripts/check-restore-drill-evidence.sh
```

If neither local Postgres nor a successful workflow run is available, file a
dated waiver under `docs/audits/WAIVER_P0_13_….md` with an expiry instead of
faking green — honesty over theater.

### 7.2 Backup Monitoring Alerts

Configure alerts for:

- Backup job failure
- Backup age > 25 hours (for daily backups)
- Backup size anomaly (> 50% change)
- Storage quota approaching limit

---

## 8. Disaster Recovery Scenarios

Times below are planning estimates for the **implemented** daily-logical-backup
path unless marked aspirational. They are not automated SLOs.

### Scenario A: Single Service Failure

| Step | Action                                  | Expected RTO |
| ---- | --------------------------------------- | ------------ |
| 1    | Kubernetes auto-restarts pod            | < 1 minute   |
| 2    | Health check detects failure            | < 30 seconds |
| 3    | Load balancer routes to healthy replica | Immediate    |

### Scenario B: Database Corruption

| Step | Action                                                                                                       | Expected RTO                              |
| ---- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| 1    | Detect via monitoring alert                                                                                  | < 5 minutes                               |
| 2a   | **Implemented:** restore latest logical dump (`pg-restore.sh`)                                               | 30–90 minutes                             |
| 2b   | **Implemented (single-node compose):** PITR to just before the corruption (`pg-pitr-restore.sh`, runbook §7) | 3-17 minutes measured/extrapolated (§2.1) |
| 3    | Verify data integrity (counts / smoke)                                                                       | 5–15 minutes                              |
| 4    | Resume normal operations                                                                                     | Total often 1–2 hours                     |

Data lost on the logical-dump path is bounded by the last successful daily dump
(plus any newer offsite copy), i.e. up to ~24 h RPO. With compose PITR it is the writes after
the chosen target time (or after the last shipped WAL segment, ≤ 5 minutes, on a host loss).

### Scenario C: Complete Infrastructure Loss

| Step | Action                                   | Expected RTO           |
| ---- | ---------------------------------------- | ---------------------- |
| 1    | Provision new infrastructure (Terraform) | 10–20 minutes          |
| 2    | Deploy platform (Helm/Docker Compose)    | 5–10 minutes           |
| 3    | Restore database from logical backup     | 15–60 minutes          |
| 4    | Restore object storage (operator-owned)  | 10–30 minutes          |
| 5    | Verify and resume                        | 10 minutes             |
|      | **Total**                                | **~1–2 hours typical** |

### Scenario D: Ransomware/Security Breach

| Step | Action                             | Expected RTO  |
| ---- | ---------------------------------- | ------------- |
| 1    | Isolate affected systems           | Immediate     |
| 2    | Assess scope of compromise         | 1–4 hours     |
| 3    | Provision clean infrastructure     | 20 minutes    |
| 4    | Restore from verified clean backup | 30–60 minutes |
| 5    | Rotate all secrets and credentials | 30 minutes    |
| 6    | Verify integrity and resume        | 1 hour        |
|      | **Total**                          | **3–7 hours** |

---

## 9. Backup Retention Policy

### 9.1 Implemented (shipped scripts / Helm defaults)

| Backup Type                          | Retention                                                     | Where                                                |
| ------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------- |
| Daily logical dumps (`pg-backup.sh`) | 30 days (`dr.backup.retentionDays` / `BACKUP_RETENTION_DAYS`) | Backups PVC                                          |
| Offsite encrypted copy (prod)        | ≥ PVC days via `objectLock.retainDays` (WORM)                 | Documented `s3://` URI; **independent** of PVC prune |
| Pre-upgrade / ad-hoc dumps           | Operator-managed                                              | Same volume / offsite prefix                         |
| Restore-drill CI artifacts           | 90 days (GitHub Actions)                                      | Workflow artifact only — not production DR           |

`pg-backup.sh` retention prune only deletes under `BACKUP_DIR` (PVC). Offsite
objects are retained independently. Production Object Lock
(`BACKUP_S3_OBJECT_LOCK_*`) refuses early deletion until retain-until; the
chart does not create the bucket — operators must enable Object Lock at
creation and align lifecycle policies.

### 9.2 Aspirational (not shipped)

| Backup Type                | Example retention             | Notes                                                                                                    |
| -------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| WAL archive (compose PITR) | ≥ the oldest kept base backup | Object Lock `BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS` (default 35); bucket lifecycle expires older WAL (owner) |
| Weekly / monthly tiers     | 90 days / 1 year              | Needs separate schedules + lifecycle                                                                     |
| Compliance archives        | multi-year / Glacier          | Legal hold — outside this chart                                                                          |

---

## 10. Environment Variables

Variables actually read by `pg-backup.sh` / Helm CronJob (not legacy aliases):

| Variable                                       | Description                                                                   | Default / Helm                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `DATABASE_URL`                                 | BYPASSRLS backup role URL                                                     | Secret `BACKUP_DATABASE_URL`                                               |
| `BACKUP_DIR`                                   | Dump directory                                                                | `/backups` (CronJob)                                                       |
| `BACKUP_RETENTION_DAYS`                        | Prune artifacts older than N days                                             | `30` (`dr.backup.retentionDays`)                                           |
| `BACKUP_AGE_RECIPIENT`                         | age public key — encrypt dumps at rest                                        | Secret when `dr.backup.encrypt.enabled`                                    |
| `BACKUP_AGE_IDENTITY_FILE`                     | age private key file for restore                                              | —                                                                          |
| `BACKUP_AGE_IDENTITY`                          | age private key inline (optional)                                             | —                                                                          |
| `BACKUP_GPG_RECIPIENT`                         | GPG recipient — encrypt dumps at rest                                         | —                                                                          |
| `BACKUP_ENCRYPT`                               | Require encryption keys (`1` / `true`)                                        | set by CronJob when encrypt enabled                                        |
| `BACKUP_ALLOW_PLAINTEXT`                       | `1` keeps an unencrypted dump; otherwise refused (PRC-L383)                   | CronJob sets it only when encrypt is disabled (non-prod)                   |
| `BACKUP_OFFSITE_URI`                           | Offsite destination (`s3://bucket/prefix/`)                                   | `dr.backup.offsite.uri`                                                    |
| `BACKUP_REQUIRE_OFFSITE`                       | Fail if offsite URI missing (`1` / `true`)                                    | set when `offsite.enabled`                                                 |
| `BACKUP_S3_SSE`                                | S3 server-side encryption (`AES256`, `aws:kms`)                               | `dr.backup.offsite.sse`                                                    |
| `BACKUP_S3_SSE_KMS_KEY_ID`                     | KMS key when `BACKUP_S3_SSE=aws:kms`                                          | `dr.backup.offsite.sseKmsKeyId`                                            |
| `PITR_OFFSITE_URI`                             | PITR prefix (`s3://bucket/prefix/`; `base/` and `wal/` below it)              | compose `wal-shipper` (required); `pg-basebackup.sh`, `pg-pitr-restore.sh` |
| `WAL_ARCHIVE_DIR` / `WAL_SHIP_INTERVAL`        | `pg-wal-ship.sh` archive directory / seconds between passes                   | `/wal-archive` / `10`                                                      |
| `BASEBACKUP_DATABASE_URL`                      | Replication-capable URL for `pg-basebackup.sh` (else it reads stdin)          | —                                                                          |
| `PITR_PGDATA` / `PITR_CHOWN` / `PITR_TIMELINE` | `pg-pitr-restore.sh` target directory / owner uid:gid / `latest` or `current` | — / `70:70` on compose / `latest`                                          |
| `BACKUP_S3_OBJECT_LOCK_MODE`                   | `GOVERNANCE` / `COMPLIANCE`                                                   | `dr.backup.offsite.objectLock.mode`                                        |
| `BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS`            | Object Lock retain-until days                                                 | `dr.backup.offsite.objectLock.retainDays`                                  |

Schedule is Helm `dr.backup.schedule` (default `0 2 * * *`), not an env var.
Enable/disable is `dr.enabled` + `dr.backup.enabled` in values.

---

## 11. Scripted drill (G-503)

```bash
# Backup + restore into disposable DB + verify artifact
DATABASE_URL=postgresql://proctira:.../proctira \
  ARTIFACT_DIR=/opt/cursor/artifacts/restore-drill \
  bash tools/scripts/restore-drill.sh

# PHI / minor retention dry-run (explicit RETENTION_DRY_RUN=1)
DATABASE_URL=postgresql://proctira:.../proctira \
  RETENTION_DRY_RUN=1 \
  ARTIFACT_DIR=/opt/cursor/artifacts/phi-retention \
  node tools/scripts/phi-retention-job.mjs
```

Policy details: `docs/DATA_RETENTION.md`.

---

## 12. Quick Reference Commands

```bash
# Create immediate backup
bash tools/scripts/pg-backup.sh

# List available backups
ls -la .backups/ | tail -20

# Check backup integrity
pg_restore --list backup.dump | head -20

# Verify current backup status
npx proctira-install readiness | jq '.categories[] | select(.name == "db-backup")'
```

---

_Last updated: 2026-09-14 (W1-OPS-20: tip evidence requires timestamp/encryption/offsiteTarget; not prod restore)_
_Spec reference: Volume 11 — Enterprise Installation, Deployment Automation, and Readiness_
