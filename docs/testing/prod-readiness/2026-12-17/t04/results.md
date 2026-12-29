# T4 Disaster recovery: RUN results (wf_651283c316c797a3, wave 1)

Base: `77728d4b03233d0dee3072b5d53611cd418241dc` (`T/plan/base.txt`), detached worktree
`/home/ec2-user/ProctiraErp/.agents/worktrees/prt1217-t04-run`. No product code changed in this step.
`L` = this folder; raw evidence in `L/evidence/`, lane tooling in `L/tooling/`.

Host clock note: the host stalled for long periods between commands (the step started 2026-12-18 and P2-P5 ran on
2026-12-28/29). Each measurement below is taken inside one continuous run, so the stalls do not affect the figures.

## Verdicts

| #   | Criterion                                                                                                                                                    | Target (decision PRT-D11)                                                        | Measured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Verdict                                                                                                                                                             | Evidence                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 0   | Product has a PITR configuration                                                                                                                             | WAL archiving + base backups + replay-to-time tooling in the shipped config      | **None.** No `wal_level`/`archive_*` in `docker-compose.yml`, `infrastructure/docker/docker-compose.production.yml` or `infrastructure/helm/proctira-platform/values.yaml`; `docs/BACKUP_RESTORE.md` §1.1 rows "Continuous WAL archiving" and "PITR ≤ 5 minutes RPO" say "Not in default chart". Drills 1 and 5 ran on the lane prototype (`L/tooling/compose-t04.yml`, `wal-ship.sh`, `basebackup.sh`, `pitr-restore.sh`)                                                                                                             | **FAIL** → defect **PRT-T04-1**                                                                                                                                     | `L/evidence/s0-compose-config.yml`, this table                                             |
| 1a  | PITR RPO (primary host lost together with its local WAL archive; recover from base backup + offsite WAL)                                                     | ≤ 5 min                                                                          | **47.4 s**. 877 writes acknowledged before the loss; the 172 acknowledged after the last shipped segment were lost (newest restored write 16:11:17.329, newest acknowledged 16:12:04.682)                                                                                                                                                                                                                                                                                                                                              | **PASS** (prototype config)                                                                                                                                         | `L/evidence/P1.json`, `probe-p1.jsonl`, `p1-restored-markers.txt`                          |
| 1b  | PITR RTO (loss → gateway Ready and accepting marked writes, 8 consecutive good ticks)                                                                        | ≤ 30 min                                                                         | **156.0 s** (staging: fetch + decrypt + untar 145.4 s; promoted at 150.3 s; Service switched at 152.4 s). Extrapolated to the T3 volume (7.38 GB): **≈ 12-17 min** (see below)                                                                                                                                                                                                                                                                                                                                                         | **PASS** (prototype config)                                                                                                                                         | `L/evidence/P1.json`, `p1-restore.txt`                                                     |
| 1c  | Recovery to a timestamp T contains every write committed ≤ T and none after T                                                                                | exact                                                                            | T = 2026-12-19 16:09:04.872 UTC (between write 220's response and write 221's start): **220 of 220** acknowledged writes ≤ T present, **0 of 776** after T present. Staged 197.3 s, promoted 205.1 s                                                                                                                                                                                                                                                                                                                                   | **PASS** (prototype config)                                                                                                                                         | `L/evidence/P5.json`, `p5-restored-markers.txt`, `p5-restore.txt`                          |
| 2a  | Encrypted offsite restore RPO                                                                                                                                | ≤ 24 h (policy: time since the last dump)                                        | **161.1 s** = dump snapshot 18:13:34.6 → loss 18:16:16 (102 s backup + 60 s of further writes, drill design). 678 acknowledged, 602 lost (all after the snapshot)                                                                                                                                                                                                                                                                                                                                                                      | **PASS**                                                                                                                                                            | `L/evidence/P2.json`, `p2-backup.out`, `p2-restored-markers.txt`                           |
| 2b  | Encrypted offsite restore RTO (loss → fresh Postgres → fetch from MinIO → full decrypt check → `pg-restore.sh` as the migrator with grants → gateway writes) | ≤ 4 h policy; stretch ≤ 30 min at this size                                      | **349.2 s** (fresh Postgres reachable 24.9 s; restore done 348.6 s; migrations no-op PASS 394.4 s). Extrapolated to the T3 volume: **≈ 37 min**                                                                                                                                                                                                                                                                                                                                                                                        | **PASS** (policy and stretch at SCALE=1); stretch **not** met by extrapolation at the T3 volume                                                                     | `L/evidence/P2.json`, `p2-restore.log`, `p2-migrate-noop.log`                              |
| 3a  | Pod loss: force-delete one gateway pod                                                                                                                       | failed-request window ≤ 2 s; 3 replicas Ready ≤ 60 s; 0 acknowledged writes lost | **0** failed requests (175 ticks × 3 checks); 3 Ready after **17.0 s**                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | **PASS**                                                                                                                                                            | `L/evidence/P3.json`, `p3-pods-before.txt`, `p3-pods-after.txt`                            |
| 3b  | Pod loss: kill one container in place (`crictl stop --timeout 0` on prt1217-worker3)                                                                         | same                                                                             | **0** failed requests (177 ticks); 3 Ready after **16.2 s**; 455 writes acknowledged in P3, **0 lost**                                                                                                                                                                                                                                                                                                                                                                                                                                 | **PASS**                                                                                                                                                            | `L/evidence/P3.json`, `p3-kill.log`                                                        |
| 4a  | Node loss (lane-only node `prt1217-worker4`, decision PRT-C06): acknowledged writes lost                                                                     | 0                                                                                | **0**: keep-alive probe 1,948 acknowledged, new-connection probe 1,769 acknowledged, all present on the primary after recovery (run 2; run 1: 1,913, 0 lost)                                                                                                                                                                                                                                                                                                                                                                           | **PASS**                                                                                                                                                            | `L/evidence/P4.json`, `p4-restored-markers.txt`, `p4nc-restored-markers.txt`               |
| 4b  | Node loss: failed-request window                                                                                                                             | ≤ 60 s                                                                           | Detection: node NotReady and the worker4 gateway pod NotReady at **44.0 s** (run 1: 46.6 s). New-connection probe: 23 failed requests between 0.6 s and 42.0 s after the stop (requests kube-proxy still sent to the dead endpoint), longest consecutive failure 8.0 s, plus 1 isolated 2 s write timeout at 280.1 s with no cluster event at that time; 24 of 3,368 requests failed. Keep-alive probe: 2 failed (run 1: 0, because its pooled connection stayed on a live pod)                                                        | **PASS** (44 s window)                                                                                                                                              | `L/evidence/P4.json` `newConnectionProbe`, `probe-p4nc.jsonl`, `probe-p4.jsonl`            |
| 4c  | Node loss: full replica count Ready again                                                                                                                    | ≤ 6 min (360 s)                                                                  | Gateway (Deployment): eviction at **347.9 s** (44 s detection + 300 s default `unreachable` toleration), replacement Ready on prt1217-worker at **363.3 s** (run 1: 351.4 s / 371.9 s). Standby (StatefulSet): Kubernetes keeps the pod Terminating while the node is unreachable; after a 60 s observation the operator applied `node.kubernetes.io/out-of-service=nodeshutdown:NoExecute` (408.5 s); rescheduled to prt1217-worker2 at 417.2 s, re-seeded, Ready and streaming at **486.5 s**, caught up at 507.3 s (run 1: 474.5 s) | **FAIL** (gateway 3.3 s / 11.9 s over; the target did not count the 40 s detection grace) → **PRT-T04-3**. Standby needs an operator step by design (owner item O7) | `L/evidence/P4.json`, `p4-timeline.jsonl`, `p4-pods-sts-stuck.txt`, `p4-pods-during.txt`   |
| 4d  | Node loss: data integrity after recovery                                                                                                                     | standby equal to primary                                                         | At the same replay LSN: `t04-p4%` markers 3,719 with equal md5, `comms_circulars` 5,421, students 10,000, attendance 1,800,000, grade entries 240,000, fee payments 30,000 on both; `diff` empty (run 1 also equal)                                                                                                                                                                                                                                                                                                                    | **PASS**                                                                                                                                                            | `L/evidence/p4-integrity-primary.txt`, `p4-integrity-standby.txt`, `p4-integrity-diff.txt` |
| 4e  | Node returns                                                                                                                                                 | node Ready, cluster whole                                                        | `docker start` → worker4 Ready in **3.2 s** (run 1: 4.5 s); out-of-service taint removed; 5 nodes Ready; then worker4 deleted (teardown) and the cluster is back to its 4 planned nodes                                                                                                                                                                                                                                                                                                                                                | **PASS**                                                                                                                                                            | `L/evidence/p4-nodes-after.txt`, `teardown.log`                                            |
| 5   | Targets stated, measured, met and recorded                                                                                                                   | all of the above                                                                 | All stated (PRT-D11) and measured. Not met: criterion 0 (no PITR configuration in the product) and 4c (replica restore 363 s against 360 s). The PITR legs pass only on the lane prototype                                                                                                                                                                                                                                                                                                                                             | **PARTIAL**                                                                                                                                                         | this file                                                                                  |

### Extrapolation to the T3 volume (labelled extrapolation, not measured)

T3 database: 7.38 GB (`T/t03-migration-rehearsal/results.md`). All T4 Postgres containers ran at 0.2-0.25 CPU.

- PITR: base staging moved a 1.47 GB cluster in 145.4 s (P1, 10.1 MB/s) and 197.3 s (P5, 7.5 MB/s). At 7.38 GB:
  730-990 s staging + ≈ 10 s promote/switch ≈ **12-17 min**. WAL replay time is extra and grows with the write volume
  since the base backup (here 11-17 segments, < 5 s); base backups must be frequent enough to bound it.
- Offsite logical restore: 1.108 GB restored in 323.7 s (3.42 MB/s, decrypt + `pg_restore --single-transaction`).
  At 7.38 GB ≈ 2,156 s + 25 s fresh Postgres + 46 s no-op migration check ≈ **37 min** (within the 4 h policy, over the
  30 min stretch). The dump took 101.9 s at 1.1 GB, so ≈ 11 min at 7.38 GB.

## Setup (commands run, in order)

`T/plan/kubeconfig`, `PATH=T/bin:$PATH`; every heavy step behind `~/bin/server-guard.sh` (it failed for 17 minutes on
2026-12-18 09:46-10:03; the lane waited).

1. `git -C /home/ec2-user/ProctiraErp worktree add --detach W/prt1217-t04-run 77728d4b0…`; `pnpm install --frozen-lockfile`
   in a `prt1217-t04-install` scope.
2. `tooling/secrets.sh`: random values into `L/secrets/` (0700/0600; values never printed); age identity made in the
   dr-tools image.
3. Compose project `prt1217-t04` from `tooling/compose-t04.yml` (`docker compose config` → `evidence/s0-compose-config.yml`,
   redacted). Services extend the root `docker-compose.yml` services (same images, role bootstrap init scripts):
   `t04-postgres` (postgis 16-3.4, PITR settings below, 127.0.0.1:36450), `t04-pg-restore` (restore target, 36451, only
   while the primary is down), `t04-minio` (36452/36453), `t04-redis`, `t04-rabbitmq`, `t04-wal-shipper` (dr-tools image).
   PITR settings (the prototype for PRT-T04-1): `wal_level=replica`, `archive_mode=on`, `archive_timeout=60s`,
   `archive_command` = atomic copy to a local archive volume, `wal_recycle=off`, `max_wal_size=1GB`.
4. MinIO bucket `prt1217-t04-offsite` created with Object Lock (`evidence/s0-bucket.log`).
5. `run-target-database-migrations.sh` as the NOSUPERUSER migrator: 241 files to 375, 148 s, FORCE RLS PASS
   (`evidence/s0-migrate.log`).
6. `seed-prodlike-volume.sh` `SCALE=1 TENANTS=5 DAYS=180` (R5 reference size): 10,000 students, 1.8 M attendance rows,
   240,000 grade entries, 40,000 invoices, 30,000 payments; DB 1.47 GB; 1,430 s (`evidence/s0-seed.log`,
   `s0-source-counts.txt`). `proctira_backup` role (BYPASSRLS + pg_read_all_data), as R5.
7. Base backup (`tooling/basebackup.sh`): `pg_basebackup -Ft -X none -c fast -z` streamed into `age -e` in the
   dr-tools image, one `put-object` with Object Lock GOVERNANCE 1 day, size + retention read back: 199,122,999 bytes,
   150.7 s (`evidence/s1-basebackup.txt`). WAL shipper (`tooling/wal-ship.sh`): gzip → age → put-object with Object Lock →
   head/retention read-back → delete local; segments 16-310 KB each after compression.
8. `kind load docker-image` of `prt1217/api-gateway:n-77728d4b0323` (id `sha256:b6b405…` = T2 `images.json`) onto the 3
   workers, 216 s. Clean Helm install of N with `tooling/gateway-up.sh`: argv captured from
   `deploy-service-helm.sh` with `DRY_RUN=1` (`evidence/s2-helm-argv-template.txt`); the only substitution is the release
   name `proctira-api-gateway` → `prt1217-t04-api-gateway` plus `--kube-context kind-prt1217` (the chart still names the
   objects `proctira-api-gateway` inside namespace `prt1217-t04`). Values: `values-production.yaml` then
   `tooling/values-t04.yaml` (3 replicas, PDB minAvailable 2, hostname/zone spread ScheduleAnyway, maxUnavailable 0,
   HPA off, requests 50m/256Mi) and `L/secrets/values-gateway-extra.yaml`. ExternalSecret from the lane's
   `prt1217-t04-fake-store` (SecretSynced). Install exit 0 in 108.5 s; the 3 pods restarted 3 times at first boot because
   RabbitMQ was down (OOM, see deviations), then Ready on worker, worker2, worker3. NodePort 30305 → 127.0.0.1:36305.
9. Probe: `tools/scripts/prod-rehearsal/probe.mjs` unmodified (250 ms ticks: `/health/ready`, authenticated circular
   list, marked circular write with Idempotency-Key), bearer from `tooling/mint-token.mjs` (HS256, the token-service claim
   shape, tenant `prodlike-1`). RTO/RPO computed with the probe's own `computeRto`/`computeRpo`.

## Drill phases (`tooling/run.sh`)

- **P1** (2026-12-19 16:08-16:15): probe 240 s; `docker kill` primary + shipper, `compose rm`, `docker volume rm` of the
  data volume **and** the local WAL archive (host loss); `pitr-restore.sh <base> latest`: base + all offsite WAL
  objects decrypted into the restore volumes, `restore_command = cp`, `recovery_target_action=promote`; Service
  `t04-postgres` Endpoints switched to the restore target; shipper restarted (timeline 2, `00000002.history` shipped).
- **P2** (2026-12-28 18:13-18:22, attempt 2): `pg-backup.sh` from the dr-tools image (the CronJob runtime) as
  `proctira_backup`, `BACKUP_ENCRYPT=1`, `BACKUP_VERIFY_DECRYPT=1`, `BACKUP_REQUIRE_OFFSITE=1`, offsite
  `s3://prt1217-t04-offsite/pg-backups/` with Object Lock GOVERNANCE (verified read-back); the local copy existed only in
  the exited container. 60 s more writes; every lane Postgres container, its volumes and the WAL archive destroyed;
  fresh `t04-postgres`; operator container = dr-tools image + the deployed commit checkout read-only (runbook
  `docs/runbooks/restore.md` §1-§3): `aws s3 cp` from offsite, `age --decrypt -o /dev/null` MAC check, `pg-restore.sh`
  with `RESTORE_AS_ROLE=proctira` (grants re-applied), then `run-target-database-migrations.sh` no-op PASS.
  Attempt 1 (2026-12-19, `evidence/p2-attempt1/`) failed: `pg-restore.sh` → "could not connect to target" immediately after
  compose reported the fresh Postgres healthy (defect PRT-T04-2). Before attempt 2 the lane re-seeded the primary from
  attempt 1's offsite dump (setup, not measured: `evidence/s3-reseed-*`; 1,800,000 attendance rows, 900 earlier markers)
  and P2 now waits for TCP before restoring. `lossAtMs` for attempt 2 is 18:16:16.000: the script logged the loss to
  the second and its JSON summary failed on a grep of the wrong file (`artifactBytes`), so `P2.json` was assembled from
  the recorded run values; the first failed probe request is at 18:16:16.032, so the error is < 32 ms.
- **P3** (2026-12-29 02:26-02:28): force delete (`--grace-period=0 --force`) of one pod, wait 3 Ready; 30 s; container
  kill in place; wait 3 Ready; 30 s.
- **P5** (2026-12-29 02:37-02:40): primary stopped (budget: the restore target runs only while the primary is down);
  `pitr-restore.sh <P1 base> '<T>' current` (timeline 1); markers compared; primary restarted afterwards and the
  Endpoints switched back (`evidence/p5-restart-primary.log`). Attempt 1 of P5 died at argument validation before any
  restore (`evidence/run-P5-attempt1.log`).

## Assumptions

- SCALE=1, 5 tenants (the 2026-11-30 R5 reference size) so RTO is comparable; production-scale RTO is extrapolated from
  measured MB/s to the T3 volume, not measured.
- The PITR legs prove the PRT-D10 design on a lane prototype, not shipped product configuration (criterion 0 FAIL).
- MinIO with Object Lock GOVERNANCE (1-day retention) stands in for the production offsite bucket; it is on the same
  host, so "offsite" means "outside the database host's containers and volumes", not another region.
- The gateway runs headless HS256 auth (`ALLOW_LOCAL_HS_AUTH=1`, the PRC-M011 approved-headless path) because the T4
  budget has no IdP; IdP restore was measured in R5 (sign-in back 95.5 s after the loss) and is not repeated.
- In P1/P2 the gateway reached the restored database as soon as the Endpoints were switched, before the no-op migration
  check and without the erasure re-apply (`RESTORE_SKIP_ERASURE_REAPPLY=1`, disposable data). The runbook switches
  traffic only after those steps, so production RTO adds their time (P2: +46 s).

## Deviations and environment notes

- CPU: the plan gives T4 0.4 CPU. Live caps were postgres 0.2, rabbitmq 0.08, wal-shipper 0.07, minio 0.03, redis 0.02 =
  0.40, plus transient dr-tools containers at 0.2 during backup/restore steps and minio at 0.08 during P1 (0.45-0.65 CPU
  for minutes). Memory stayed ≤ 2.0 GiB live (postgres 1 GiB, restore target only while the primary was down).
- P4 added `prt1217-worker4` (0.5 CPU / 1 GiB, peak 467 MiB used) outside the plan caps for 3 h 19 min (container 03:50-07:09, joined 05:25, on
  2026-12-29), decision PRT-C06.
- RabbitMQ was OOM-killed three times at 320/512 MiB (Erlang sized itself from the 61 GiB host); fixed in the lane file
  with `+S 1:1 +A 4` and `total_memory_available_override_value`. Its healthcheck stays "unhealthy" at 0.08 CPU while the
  broker serves the gateway. Lane capacity issue, not a product defect.
- The lane's shared-network design: datastores are named `t04-*` because `prt1217-net` already carries T2's
  `postgres`/`redis`/`minio`/`rabbitmq` aliases, and they attach to `prt1217-net` only (Docker 25 cannot attach two
  bridges at create: the first start failed with "conflicts with existing route").
- Protected containers: names unchanged; the `proctira-uatenv-*` app containers show new StartedAt 2026-12-28T02:57Z,
  a redeploy by the UAT workflow (T4 never addresses those names; every T4 command is pinned to `prt1217-t04*`).
  `evidence/protected-diff.txt`.

## P4 node loss (decision PRT-C06, 2026-12-29)

- `tooling/worker4-up.sh`: kind cannot add a node to a running cluster, so the lane repeated kind's worker creation by
  hand: same image digest, labels and run flags as prt1217-worker3 (`docker inspect`), `--cpus 0.5 --memory 1024m`,
  worker3's `/kind/kubeadm.conf` with this node's IP (172.28.17.17), provider-id, `system-reserved = MemTotal − 1 GiB`
  and a fresh 1 h bootstrap token, `kubeadm join`. Ready 22 s after the join started; allocatable 924Mi. Attempt 1 stopped
  at the lane's own config check (`evidence/p4-worker4-up-attempt1.log`). Label `prt-lane=t04`, taints
  `prt-t04=only:NoSchedule` and `prt-t04=only:NoExecute`. The NoExecute taint was added because T2's DaemonSet
  `prt1217-t02-registry-proxy` has no node selector and placed a 4th pod on worker4 (≈ 8 min, 05:25-05:33); the taint
  removed it, T2's three original DaemonSet pods were never touched and the DaemonSet reported 3/3
  (`evidence/p4-t02-ds-before.txt`, `p4-t02-ds-after.txt`).
- `tooling/p4-workloads.sh`: `prt1217-t04-standby` (StatefulSet, postgis 16 hot standby streaming from `t04-postgres`,
  emptyDir data seeded by `pg_basebackup -R` in an init container, 24-30 s) and `prt1217-t04-gw-w4` (Deployment, 1
  replica, the Helm release's live pod template, so the release NodePort Service and PDB select it as a 4th replica).
  Placement: toleration for `prt-t04` plus a **preferred** node affinity for `prt-lane=t04` instead of the hard
  nodeSelector in the decision. A nodeSelector would pin each replacement to the lost node (Pending), so rescheduling
  onto the other workers could not be measured. Both pods were verified on worker4 before each run. Standby attempt 1
  crash-looped (`max_connections` lower than on the primary; `evidence/p4-workloads-attempt1.log`).
- `tooling/p4-node-loss.sh`: two probes (`probe.mjs` keep-alive and `tooling/probe-nc.mjs`, a new TCP connection per
  request, so kube-proxy picks a backend each time); `~/bin/server-guard.sh`; `docker stop prt1217-worker4`; a 1 s sampler
  (node Ready, T4 pods, the primary's `pg_stat_replication`); the operator out-of-service step 60 s after eviction;
  integrity compare; `docker start`; out-of-service taint removed. Run 1 (06:35-06:44, `evidence/p4-run1/`) had only
  the keep-alive probe, which saw 0 failures because its pooled connection never used the dead pod. Run 2 (06:58-07:07,
  `evidence/P4.json`) added the new-connection probe and is the recorded run.
- T2 during P4: no T2 pod was on worker4 except the DaemonSet pod above. T2 itself upgraded its platform release at
  07:06:53 (Helm revision 5, recorded read-only in `teardown.log`); that is T2's own work, not caused by T4.

## Teardown (2026-12-29 07:09-07:10, `tooling/teardown-t04.sh`, `evidence/teardown.log`)

Deleted `prt1217-t04-gw-w4`, `prt1217-t04-standby`, the replication Secret; drained and deleted node `prt1217-worker4`,
`docker rm -v` of its container and `/var` volume, its bootstrap token; the postgis image the standby loaded on
worker/worker2/worker3 (`crictl rmi`); `helm uninstall prt1217-t04-api-gateway`; namespace `prt1217-t04`;
ClusterSecretStore `prt1217-t04-fake-store`; `docker compose -p prt1217-t04 down -v` (all containers and volumes,
including the MinIO offsite bucket data and the WAL archive); the stats monitor. Verified: 4 nodes Ready (control-plane,
worker, worker2, worker3), namespace gone, 0 `prt1217-t04*`/worker4 containers, 0 `prt1217-t04*` volumes; the only
listener left in 36305/36450-36453 is 127.0.0.1:36305, the control-plane's kind `extraPortMappings` port (cluster-owned,
removed with the cluster). `fs.inotify.max_user_instances` is still 512 (cluster teardown restores it, PRT-C02). Kept for
the program teardown: worktree `W/prt1217-t04-run`, `L/secrets/` (0700; plan §1 deletes it at teardown), evidence (7.2 MB).

## After the fix (CODE step, pass 1, 2026-12-29)

Branches from origin/main `d5765075a`: `fix/prt1217-t04-pitr` (PRT-T04-1, PRT-T04-2) and
`fix/prt1217-t04-node-tolerations` (PRT-T04-3). Re-runs of the failing legs (decision PRT-T04-D12),
evidence in `L/evidence/fix/`:

| #            | Criterion                                                                                                                                 | Target                                                        | Measured on the fix                                                                                                                                                                                                                                                                                                                                                                         | Verdict                                                               | Evidence                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 0            | Product has a PITR configuration                                                                                                          | WAL archiving + base backups + replay-to-time tooling shipped | Production overlay: `wal_level=replica`, `archive_mode=on`, `archive_timeout=60s`, fsync'd atomic `archive_command`, `wal-shipper` (`pg-wal-ship.sh`); `pg-basebackup.sh`, `pg-pitr-restore.sh` in the dr-tools image; `check-compose-contract.mjs` fails origin/main with 6 PITR errors and passes the branch                                                                              | **PASS**                                                              | `fix/failing-first-pitr-compose.txt`                                                                        |
| 1c'          | PITR to T with the shipped scripts and settings (`tools/scripts/pitr-drill.sh`, host loss incl. local WAL archive, 0.5 CPU per container) | every write ≤ T, none after                                   | 20,000-row run: 20,025 of 20,025 ≤ T, 0 of 25 after (RTO 13.9 s). 5,000,000-row run: 5,000,025 ≤ T, 0 of 25 after; Postgres log "recovery stopping before commit of transaction 774"                                                                                                                                                                                                        | **PASS**                                                              | `fix/pitr-drill-run1/pitr-drill.json`, `fix/pitr-drill-volume/pitr-drill.json`, `pitr-drill-postgres-t.log` |
| 1b'          | PITR RTO, shipped scripts (loss → staged → promoted)                                                                                      | ≤ 30 min                                                      | 5,000,000 rows, 185 MB encrypted base: to T 59.4 s, to latest 61.9 s (staging 44-45 s)                                                                                                                                                                                                                                                                                                      | **PASS**                                                              | `fix/pitr-drill-volume/pitr-drill.json`                                                                     |
| 1a'          | PITR RPO                                                                                                                                  | ≤ 5 min                                                       | Not re-measured: the drill switches and ships WAL before the loss (RPO 0 by design). RUN P1 (same `archive_timeout`) stays the figure: 47.4 s. New finding: the shipper moved 120 segments (1.92 GB WAL, 322 MB encrypted) in 791 s at 0.5 CPU, 9.1 segments/min. The 5-minute RPO holds only while WAL is written slower than about 146 MB/min; a bulk load builds a backlog (13 min here) | **PASS** for steady load; **PARTIAL** under bulk load (owner item O8) | `fix/pitr-drill-volume/pitr-drill-shipper.log`                                                              |
| P2 attempt 1 | Fresh Postgres "healthy" implies TCP accepts (PRT-T04-2)                                                                                  | 0 refused                                                     | Compose race at 0.2 CPU (T4 lane cap), 3 rounds each: origin/main compose 3 of 3 refused TCP right after `up --wait`; branch 0 of 3. Mechanism: at 0.2 CPU the init-only server answered the socket probe for 12 s while TCP was refused (17 samples). At default CPU the 10 s interval hides the window (0 of 5 on both)                                                                   | **PASS**                                                              | `fix/hc-race-cpu02.txt`, `fix/hc-probe-window.txt`, `fix/hc-race.txt`                                       |
| 4c           | Node loss: full replica count Ready again                                                                                                 | ≤ 360 s                                                       | `prt1217-worker4` stopped with two 1-replica `pause` Deployments: the rendered production tolerations (30 s) → replacement scheduled 81.7 s, Ready **88.6 s**; default tolerations (control) → Ready 358.7 s. Node NotReady at 46.8 s                                                                                                                                                       | **PASS** (fixed)                                                      | `fix/p4b.json`, `fix/p4b-timeline.jsonl`, `fix/p4b-rendered-tolerations.json`                               |

Commands: `node tools/scripts/check-compose-contract.mjs [--root <origin/main copy>]`;
`docker build -f infrastructure/docker/Dockerfile.dr-tools -t prt1217/dr-tools:t04-pitr .`;
`PITR_DRILL_IMAGE=prt1217/dr-tools:t04-pitr PITR_DRILL_NAME=prt1217-t04-drill[v] PITR_DRILL_CPUS=0.5 [PITR_DRILL_ROWS=5000000] bash tools/scripts/pitr-drill.sh`;
`HC_RACE_OVERRIDE=tooling/hc-race-cpu.yml bash tooling/hc-race.sh <worktree> <label> 3`; `bash tooling/hc-probe-window.sh <worktree> 0.2`;
`bash tooling/p4b-tolerations.sh`. Every heavy step ran behind `~/bin/server-guard.sh`.

Notes:

- The 4c re-run used `pause` pods, not the gateway release: the chart render check proves the gateway pod spec
  carries the tolerations; the run proves the eviction timing. A gateway replacement adds its start time (15 s in RUN).
- The 4c re-run and the first 5,000,000-row drill attempt: the first volume drill stopped at its old fixed 5-minute
  shipping wait (the backlog finding above); the wait is now `PITR_DRILL_SHIP_TIMEOUT` (default 1800 s) and the
  recorded run is the second one.
- Teardown of the re-runs: `prt1217-t04-drill*`, `prt1217-t04-hc*` and `prt1217-t04-hcprobe` containers, volumes
  and networks removed by the scripts; `prt1217-worker4` drained, deleted, `docker rm -v`, its bootstrap token
  deleted; namespace `prt1217-t04` deleted; 4 nodes Ready (`fix/p4b-teardown.log`).
