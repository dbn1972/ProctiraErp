# T4 product defects

## PRT-T04-1: no point-in-time recovery configuration

- Severity: **high** (data loss up to 24 h on the shipped compose and Helm postures; no recovery to a timestamp)
- Evidence: `results.md` criterion 0; `docs/BACKUP_RESTORE.md` §1.1 ("Continuous WAL archiving" and "PITR ≤ 5 minutes
  RPO": "Not in default chart"), §3.2/§3.3/§6.2 marked aspirational; no `wal_level`, `archive_mode` or `archive_command`
  in `docker-compose.yml`, `infrastructure/docker/docker-compose.production.yml` or
  `infrastructure/helm/proctira-platform/values.yaml` at 77728d4b0. The lane prototype that passed P1/P5 is in
  `tooling/compose-t04.yml`, `tooling/wal-ship.sh`, `tooling/basebackup.sh`, `tooling/pitr-restore.sh`; results
  `evidence/P1.json` (RPO 47.4 s, RTO 156 s) and `evidence/P5.json` (exact to T).
- Repro: start the production compose posture, `docker exec <postgres> psql -U postgres -Atc "SHOW archive_mode"` → `off`;
  there is no script that takes a physical base backup or replays WAL to a time.
- Proposed fix (decision PRT-D10): production overlay postgres `command` with `wal_level=replica`, `archive_mode=on`,
  `archive_timeout=60s`, an atomic local `archive_command`; a `wal-shipper` service (dr-tools image) running
  `tools/scripts/pg-wal-ship.sh` (gzip, age, single put-object with Object Lock, read-back, then delete local);
  `tools/scripts/pg-basebackup.sh` (`pg_basebackup -Ft -X none -z` | age | offsite, no plaintext on disk);
  `tools/scripts/pg-pitr-restore.sh` (fetch base + WAL, decrypt, `restore_command`, `recovery_target_time`, promote,
  timeline choice); add the new scripts to `Dockerfile.dr-tools`; `*.test.mjs` unit tests and a live `pitr-drill.sh`;
  update `docs/BACKUP_RESTORE.md` §1.1/§2/§3.3/§6.2 and `docs/runbooks/restore.md` with the measured figures. On
  Kubernetes with RDS, PITR stays the provider's (owner item O1). Refresh the restore-drill evidence pack on this PR
  (plan §6). Migration numbers: none needed (config and scripts; T4 range 395-397 unused).
- Review lenses: **db, infra, security** (keys and encryption, Object Lock, no plaintext on disk).

## PRT-T04-2: Postgres healthcheck reports healthy while the image's init-only server runs

- Severity: **low** (fresh volumes only: first install and restore onto a new host)
- Evidence: `evidence/p2-attempt1/p2-destroy.log` (`prt1217-t04-postgres Healthy`) immediately followed by
  `evidence/p2-attempt1/p2-restore.log` ("ERROR: could not connect to target to resolve current_database()"); the same
  call succeeded seconds later. Root cause: the root `docker-compose.yml` healthcheck is
  `pg_isready -U … -d …` over the Unix socket; on a fresh data directory the postgres image entrypoint first runs a
  temporary server with `listen_addresses=''` to execute `/docker-entrypoint-initdb.d` (here `01_runtime_roles.sql`,
  `02_local_passwords.sh`), so the socket check passes while TCP clients are refused and the server then restarts.
  Anything gated on `condition: service_healthy` (the gateway, `keycloak-db-init`, a restore step) can start during
  that window.
- Repro: `docker compose … up -d --wait postgres` on an empty volume, then immediately connect over TCP
  (`psql postgresql://…@postgres:5432/…`): refused or "the database system is shutting down"; a second later it works.
- Proposed fix: healthcheck `pg_isready -h 127.0.0.1 -p 5432 -U … -d …` (TCP) in `docker-compose.yml`, plus a compose
  contract test asserting `-h` in the postgres healthcheck; `docs/runbooks/restore.md` §2 to wait for TCP before §3.
- Review lenses: **infra**.

## PRT-T04-3: a lost node keeps a gateway replica away for about 6 minutes

- Severity: **low** (reduced capacity, not an outage: the other replicas served every request after the 44 s
  detection window)
- Evidence: `results.md` criterion 4c; `evidence/P4.json` (eviction 347.9 s, replacement Ready 363.3 s after the node
  stop; run 1 351.4 s / 371.9 s; target ≤ 360 s). `infrastructure/helm/proctira-service/values.yaml` has
  `tolerations: []` and `values-production.yaml` sets none, so every pod gets the Kubernetes default
  `node.kubernetes.io/unreachable` / `not-ready` toleration of 300 s and is only replaced 300 s after the node is
  marked NotReady (≈ 40 s). With 3 production replicas and PDB `minAvailable: 2`, a node loss leaves 2 replicas for
  about 6 minutes; a second loss in that window breaks the PDB floor.
- Repro: production values on a multi-node cluster, stop the node running one gateway pod, watch
  `kubectl get pods -w`: the replacement is created only at NotReady + 300 s.
- Proposed fix: `values-production.yaml` `tolerations` for `node.kubernetes.io/unreachable` and
  `node.kubernetes.io/not-ready` (`operator: Exists`, `effect: NoExecute`, `tolerationSeconds: 30`) for the stateless
  thin-chart services; helm-template test asserting the values; owner confirms the number (O7). Expected replica
  restore ≈ 44 s + 30 s + 15 s start ≈ 90 s.
- Review lenses: **infra**.
