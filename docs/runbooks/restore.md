# Runbook — Database restore (compose and Kubernetes)

**Owner:** platform on-call + data lead. **Targets** (quoted from
[`docs/BACKUP_RESTORE.md` §2](../BACKUP_RESTORE.md#2-rporto-targets-by-deployment-mode), not redefined):

| Mode                                                 | RPO target              | RTO target         |
| ---------------------------------------------------- | ----------------------- | ------------------ |
| Single-node compose (§2.1)                           | ≤ 24 hours              | ≤ 4 hours          |
| Single-node compose PITR (§2.1, PRT-T04-1; §7 below) | ≤ 5 minutes             | ≤ 30 minutes       |
| Kubernetes default chart (§2.2)                      | ≤ 24 hours (daily dump) | operator-dependent |
| Kubernetes target architecture (§2.2.1, not shipped) | ≤ 1 hour                | ≤ 30 minutes       |
| Managed cloud PITR (§2.3, owner account)             | ≤ 5 minutes             | ≤ 15 minutes       |

**Measured:**

| Drill                                                                      | Data                                                                         | RTO                                         | RPO    | Notes                                                                                                           |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------- |
| t08 resilience (AI test program, 2026-11-29)                               | ~5 MB synthetic dump                                                         | 23.0 s                                      | 24.1 s | superuser restore workaround (before AIT-T08-006 fix)                                                           |
| Release rehearsal R5 (this release)                                        | production-like, 77.1 MB age dump (1.8 M attendance rows)                    | 68.3 s                                      | 79.3 s | restore as the migrator, both gateways serving and writing; RPO = 60 s of writes after the dump + the 19 s dump |
| `restore-drill.yml` `restore-drill-volume` steps, run locally (2026-11-30) | SCALE=1: 5 tenants, 10,000 students, 1.8 M attendance rows, 75.8 MB age dump | restore as migrator 48 s (+ re-migrate 9 s) | —      | backup 19 s; row and security parity OK; first GitHub run pending (dispatch needs `actions: write`)             |
| T4 PITR to latest after host loss (prod-readiness 2026-12-17, P1)          | SCALE=1, 1.47 GB cluster; base backup + 11-17 offsite WAL segments           | 156.0 s (base fetch + decrypt 145.4 s)      | 47.4 s | lane copies of the §7 scripts, same Postgres settings; local WAL archive lost with the host                     |
| T4 PITR to a time T (P5)                                                   | same                                                                         | 205.1 s                                     | —      | 220 of 220 writes ≤ T present, 0 of 776 after T                                                                 |
| T4 encrypted offsite logical restore (P2)                                  | 1.1 GB age dump from MinIO (Object Lock)                                     | 349.2 s (+ no-op migrate 46 s)              | 161 s  | RPO = time since the dump (drill design)                                                                        |
| `pitr-drill.sh`, shipped scripts (PRT-T04-1 PR tree, 2026-12-29)           | 5,000,000 rows; 185 MB encrypted base backup; 0.5 CPU per container          | to T 59.4 s, to latest 61.9 s               | —      | 0 rows after T; WAL shipping 146 MB/min, so bulk loads build a backlog (BACKUP_RESTORE.md §2.1)                 |

RPO in production is the time since the last successful dump (or the pre-deploy dump),
not the drill figure.

## 0. Before you start

- Open an incident (SEV1 for data loss). Decide the restore point: newest daily dump,
  the pre-deploy dump of the bad release, or a managed-PITR timestamp.
- Never restore over the damaged database first. Restore into a **new** database, verify,
  then switch; the damaged one stays for forensics.
- You need: the age identity (secrets manager; never stored in the cluster), the bootstrap
  superuser URL of the target cluster, the migrator password.

## 1. Get the artifact

```bash
# Offsite copy (production)
aws s3 ls s3://<BACKUP_BUCKET>/logical/ | tail -5
aws s3 cp s3://<BACKUP_BUCKET>/logical/proctira-<YYYYMMDDTHHMMSSZ>.dump.age /secure/restore/
# Kubernetes PVC copy (if offsite is unavailable): copy out of a dr-tools pod mounting the backups PVC
```

Check it before use (full decrypt MAC check, then the archive's table of contents):

```bash
age --decrypt -i /secure/age.key -o /dev/null /secure/restore/proctira-<ts>.dump.age
age --decrypt -i /secure/age.key /secure/restore/proctira-<ts>.dump.age | pg_restore --list | head
```

New dumps are checked the same way at backup time when `BACKUP_VERIFY_DECRYPT=1` and the
identity is available (restore drill, operator hosts).

## 2. Prepare the target database

Fresh cluster or new database, with the roles bootstrapped (idempotent):

```bash
BOOTSTRAP_DATABASE_URL=postgresql://postgres:<pw>@<host>:5432/postgres \
MIGRATOR_PASSWORD=<pw> APP_ROLE_PASSWORD=<pw> PHI_RETENTION_ROLE_PASSWORD=<pw> \
BOOTSTRAP_DB_NAME=proctira_restored BOOTSTRAP_EXTENSIONS=1 BOOTSTRAP_PIN_MIGRATOR_ATTRIBUTES=1 \
  bash tools/scripts/bootstrap-db-roles.sh
```

A fresh Postgres container is not ready when its socket answers: on an empty volume the image
first runs an init-only server that refuses TCP (PRT-T04-2). Wait for TCP before §3:

```bash
until pg_isready -h <host> -p 5432 -U postgres; do sleep 1; done
```

The compose `postgres` healthcheck probes TCP (`pg_isready -h 127.0.0.1`), so
`condition: service_healthy` and `docker compose up --wait postgres` mean the same.

On PostGIS images or RDS, also create the untrusted extensions the source had (e.g.
`postgis`) as the superuser; `pg-restore.sh` creates trusted ones (`btree_gist`) itself and
fails with a clear message for anything it cannot create.

## 3. Restore as the migrator (AIT-T08-006)

```bash
export BACKUP_AGE_IDENTITY_FILE=/secure/age.key
DATABASE_URL=postgresql://proctira:<pw>@<host>:5432/proctira_restored \
RESTORE_AS_ROLE=proctira RESTORE_CONFIRM_DB=proctira_restored \
  bash tools/scripts/pg-restore.sh /secure/restore/proctira-<ts>.dump.age
```

What it does: decrypts into a pipe (no plaintext file, PRC-L383) and checks the whole
artifact with `pg_restore --list`, creates the dump's extensions, restores schema
`public` with `--no-owner --role=proctira` (extension-owned rows skipped), refuses unless
every restored relation is owned by `proctira`, re-applies the runtime and PHI-retention
grants (`apply-runtime-table-privileges.sh`, BACKUP_RESTORE.md §3.5).
`DATABASE_URL` may also be the bootstrap superuser with `RESTORE_AS_ROLE=proctira` (needed
when untrusted extensions must be created).

Then prove the next release can migrate (must be a no-op PASS):

```bash
MIGRATOR_DATABASE_URL=postgresql://proctira:<pw>@<host>:5432/proctira_restored MIGRATOR_ROLE_EXPECTED=proctira \
  bash tools/scripts/run-target-database-migrations.sh
```

## 3a. Re-apply erasures completed after the dump (AIT-T10-003)

A dump taken before an erasure brings the erased child or staff member back (DPDP s.12(3)).
Before any traffic reaches the restored database, re-run every erasure the source database
completed. The source is the damaged database kept for forensics (§0), or the database the
restore replaces. Run from a repository checkout at the deployed commit with dependencies
installed (`pnpm install --frozen-lockfile`); the dr-tools image does not carry it.

```bash
DATABASE_URL=<runtime proctira_app URL of proctira_restored> \
ERASURE_SOURCE_DATABASE_URL=<URL of the damaged/source database> \
ARTIFACT_DIR=/secure/restore/erasures \
  node tools/scripts/reapply-erasures.mjs
```

Or pass `ERASURE_SOURCE_DATABASE_URL` (and `RESTORE_REAPPLY_DATABASE_URL`) to `pg-restore.sh`
in §3 and it runs this step itself. Each completed source request that the restored database
does not show as `completed` is written back as `in_progress` with a new anonymization job and
run through the gateway's privacy worker code (legal-hold check, domain anonymizers,
fail-closed coverage audit). Exit 1 means at least one re-apply did not complete
(`erasure-reapply.json` lists the request and job ids and the residual): do not switch until the
DPO has resolved it. If the source database is lost too, the erasures completed after the dump
must be re-raised from the DPO's request register before switching.

## 4. Verify before switching

```bash
URL=postgresql://proctira:<pw>@<host>:5432/proctira_restored
MIGRATOR_DATABASE_URL="$URL" node tools/scripts/check-force-rls.mjs --live --require-live
MIGRATOR_DATABASE_URL="$URL" node tools/scripts/check-strict-tenant-fks.mjs --live --require-live
SRC_URL=<superuser URL of a reference copy> DST_URL=<superuser URL of proctira_restored> \
  ARTIFACT_DIR=/secure/restore/parity bash tools/scripts/restore-parity.sh
DATABASE_URL=<runtime proctira_app URL of proctira_restored> RUNTIME_ROLE_GATE_REQUIRED=1 \
  RUNTIME_ROLE_EXPECTED=proctira_app bash tools/scripts/assert-runtime-database-role.sh
```

Row counts for `tenants`, `institutions`, `students` must match the backup's source (or the
expected point in time).

## 5a. Switch — Kubernetes

```bash
NS=proctira-production
kubectl -n "$NS" scale deploy -l app.kubernetes.io/part-of=proctira-platform --replicas=0
kubectl -n "$NS" scale deploy proctira-api-gateway proctira-web --replicas=0
# Point the database URLs at the restored database: update the secrets-manager properties
# DATABASE_URL (runtime) and the platform Secret keys, then force an ExternalSecret refresh:
kubectl -n "$NS" annotate externalsecret --all force-sync="$(date +%s)" --overwrite
kubectl -n "$NS" scale deploy proctira-api-gateway proctira-web --replicas=3
kubectl -n "$NS" rollout status deploy/proctira-api-gateway --timeout=300s
```

Re-run the Deploy workflow for the current SHA afterwards so Helm state, HPA replica counts
and the platform release match the repo (it takes a fresh pre-deploy backup of the restored
database first).

## 5b. Switch — single-node compose

```bash
docker compose -f docker-compose.yml -f infrastructure/docker/docker-compose.production.yml \
  --env-file /etc/proctira/compose.env stop api-gateway etl-worker exam-document-worker web
# edit DATABASE_URL in /etc/proctira/compose.env to the restored database (or restore into
# the original name after renaming the damaged one), then:
docker compose -f docker-compose.yml -f infrastructure/docker/docker-compose.production.yml \
  --env-file /etc/proctira/compose.env up -d
curl -fsS http://127.0.0.1:3000/health/ready
```

In the single-node posture Keycloak's database (`keycloak`) lives on the same Postgres and is
lost with it, while `pg-backup.sh` dumps one database. Back it up as its own artifact
(`DATABASE_URL=postgresql://<bootstrap>@<host>/keycloak bash tools/scripts/pg-backup.sh`). After
the platform restore, re-run the `keycloak-db-init` one-shot, restore it as the `keycloak` role
with `RESTORE_CONFIRM_DB=keycloak bash tools/scripts/pg-restore.sh <keycloak-artifact>` (no
`RESTORE_AS_ROLE`), restart Keycloak, and recreate the `proctira_backup` role
(`docs/BACKUP_RESTORE.md` §3.5; roles are not in a dump). The rehearsal had sign-in back 95.5 s
after the loss.

## 6. After the switch

- One login and one marked write per affected school; `curl -fsS https://<api-host>/health/ready`.
- Announce the data-loss window (restore point → incident start). Reconcile from
  `audit_log_entries`, payment provider reports (fees) and school paper registers (attendance).
- Next scheduled `pg-backup` must succeed (`DrCronJobFailed` quiet).
- Keep the damaged database until the postmortem closes; then drop it.

## 7. Point-in-time recovery (single-node compose)

Applies to the production overlay (`infrastructure/docker/docker-compose.production.yml`,
PRT-T04-1): Postgres archives WAL and `wal-shipper` moves it, age-encrypted with Object Lock,
to `${PITR_OFFSITE_URI}/wal/`. Use it to restore to just before a bad write, or to the last
shipped segment after a host loss. It restores the whole cluster (application and `keycloak`
databases). Kubernetes on RDS/Aurora uses the provider's restore-to-time instead
(BACKUP_RESTORE.md §2.3). Below, `dc` means
`docker compose -f docker-compose.yml -f infrastructure/docker/docker-compose.production.yml --env-file /etc/proctira/compose.env`.

### 7.1 Base backups (host cron, daily and after every deploy)

```bash
set -o pipefail
dc exec -T postgres pg_basebackup -U "$POSTGRES_BOOTSTRAP_USER" -D - -Ft -X none -c fast -z \
  | dc run --rm -T --no-deps wal-shipper bash tools/scripts/pg-basebackup.sh -
```

The last output line is the offsite key (`.../base/base-<UTC>.tar.gz.age`). A PITR needs a
base backup that finished before the target, plus all WAL after it, so replay time grows
with the time since the last base backup. Expire WAL older than the oldest kept base backup
with a bucket lifecycle rule once its Object Lock retention ends.

Watch: `dc ps wal-shipper` must be healthy (it turns unhealthy 2 minutes after the last
clean pass); `dc exec -T postgres psql -U "$POSTGRES_BOOTSTRAP_USER" -c 'SELECT * FROM pg_stat_archiver'`
(`failed_count` must not grow); the `wal-archive` volume must stay near empty.

### 7.2 Restore to a time T (or `latest`)

1. Open the incident (§0) and pick T in UTC with an explicit zone, e.g. `2026-12-19 16:09:04Z`.
   Recovery stops before the first transaction that committed after T.
2. Stop writers: `dc stop api-gateway etl-worker exam-document-worker web keycloak`.
   If the database host is still running, ship what is left first:
   `dc exec -T postgres psql -U "$POSTGRES_BOOTSTRAP_USER" -c 'SELECT pg_switch_wal()'`, then
   `dc run --rm --no-deps wal-shipper bash tools/scripts/pg-wal-ship.sh --once`.
3. `dc stop postgres wal-shipper`. Keep the damaged cluster: copy the volume
   (`docker run --rm -v proctira-erp_postgres-data:/from -v proctira-erp_postgres-pre-pitr:/to <postgres image> sh -c 'cp -a /from/. /to/'`),
   then `dc rm -f postgres`, `docker volume rm proctira-erp_postgres-data` and `dc create postgres`
   (creates the empty volume). On a new host, start from step 4.
4. Stage the restore as root with the age identity (secrets manager; never left on the host)
   and read-only bucket credentials (s3:ListBucket, s3:GetObject):

   ```bash
   dc run --rm --no-deps -u 0:0 -v proctira-erp_postgres-data:/pgdata -v /secure/age.key:/secure/age.key:ro \
     -e PITR_PGDATA=/pgdata -e PITR_CHOWN=70:70 -e BACKUP_AGE_IDENTITY_FILE=/secure/age.key \
     -e AWS_ACCESS_KEY_ID=<restore key id> -e AWS_SECRET_ACCESS_KEY=<restore secret> \
     wal-shipper bash tools/scripts/pg-pitr-restore.sh '2026-12-19 16:09:04Z'
   ```

   It prints the base backup used, its start WAL segment and the number of WAL files staged.

5. `dc up -d postgres`, then wait for the end of recovery:

   ```bash
   until [ "$(dc exec -T postgres psql -h 127.0.0.1 -U "$POSTGRES_BOOTSTRAP_USER" -XAtc 'SELECT pg_is_in_recovery()')" = f ]; do sleep 2; done
   dc logs postgres | grep -E 'recovery stopping|selected new timeline'
   ```

6. Remove the recovery settings and the staged WAL, then resume archiving on the new timeline:

   ```bash
   dc exec -T postgres psql -U "$POSTGRES_BOOTSTRAP_USER" -c "ALTER SYSTEM RESET restore_command" \
     -c "ALTER SYSTEM RESET recovery_target_time" -c "ALTER SYSTEM RESET recovery_target_timeline" \
     -c "ALTER SYSTEM RESET recovery_target_action" -c "ALTER SYSTEM RESET recovery_target_inclusive" \
     -c "SELECT pg_reload_conf()"
   dc exec -T postgres rm -rf /var/lib/postgresql/data/pitr-wal
   dc up -d wal-shipper
   ```

   Take a base backup (§7.1) straight away: it is the first one on the new timeline.

7. Verify (§4: no-op migration, FORCE RLS, parity; row counts as of T). Erasures completed after
   T are undone by the restore: re-apply them (§3a) with the damaged copy as the source. Then
   start the applications (`dc up -d`) and do §6. The cut-over order and its time count
   against the RTO (T4 owner item O6).
