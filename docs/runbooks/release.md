# Runbook — Release (pre-deploy, deploy, verify, rollback)

**Owner:** release owner of the day (platform / SRE). **Workflows:**
`.github/workflows/deploy.yml` (Deploy), `.github/workflows/rollback.yml` (Rollback).
**Related:** [migration deploy procedure](../operations/migration-deploy-procedure.md),
[deploy-rollback](./deploy-rollback.md), [database-migration-rollback](./database-migration-rollback.md),
[restore](./restore.md), [incident response](./incident-response.md).

Each checklist item maps to a job of `deploy.yml` or `rollback.yml`. Tick them in the
release ticket with the run URL.

## 0. How a release reaches production

- **Automatic:** a push to `main` or `develop` → CI green → `deploy.yml` (`workflow_run`)
  deploys to **staging** (PRC-M513 staging first). Nothing reaches production automatically.
- **Manual:** Actions → **Deploy** → `Run workflow`:

  | Input         | Value                                                                                                                |
  | ------------- | -------------------------------------------------------------------------------------------------------------------- |
  | Branch        | `main` (production refuses any other ref, PRC-M513)                                                                  |
  | `environment` | `staging` first, then `production`                                                                                   |
  | `services`    | empty = every affected service; or a comma list (`api-gateway,web`) — a subset deploy does not advance the diff base |

  CLI: `gh workflow run deploy.yml --repo dbn1972/ProctiraErp --ref main -f environment=staging`.

- **Production** is always a manual dispatch from `main`, allowed only for a SHA that
  staging already runs or an ancestor of it (§1 item 3).
- **Auto-rollback (PRC-M513):** `--atomic` rolls back the release whose upgrade failed. If a
  later service upgrade or the "Verify deployment health" step fails, the `deploy` job's
  "Roll back this run's upgrades after a failure" step runs
  `deploy-service-helm.sh rollback <svc>` (previous revision) for every release this run
  already upgraded. The run stays red and the diff base does not advance.

### When the Supply Chain gate fails on a cancelled run

`supply-chain.yml` cancels an in-progress run when a newer push lands on the same ref
(`cancel-in-progress: true`). After back-to-back merges to `main`, the earlier SHA's Supply
Chain run ends `cancelled`, so that SHA's automatic Deploy fails red in `ci-gate` (item 2
below). The newest SHA still deploys normally, so nothing unverified ships; the red run is
noise. To deploy the earlier SHA itself, **re-run** the cancelled Supply Chain run (Actions →
the run → Re-run all jobs, or `gh run rerun <run-id> --repo dbn1972/ProctiraErp`). A re-run
keeps the `push` event; a fresh `workflow_dispatch` Supply Chain run does not satisfy
`--event push`. Then re-run the failed Deploy run.

## 1. Pre-deploy checklist

| #   | Check                                                                                                                                | Job / evidence                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | CI is green on the exact SHA                                                                                                         | `ci-gate` → `node tools/scripts/require-same-sha-ci.mjs --sha <sha>` (manual), `workflow_run` conclusion (automatic)                                                                   |
| 2   | Supply Chain push run is green on the SHA (advisory gate, SBOM, signing)                                                             | `ci-gate` → `require-same-sha-ci.mjs --workflow-file supply-chain.yml --event push --wait-seconds 1800`                                                                                |
| 3   | Production only: dispatched from `main`, and staging already runs this SHA or a descendant                                           | `ci-gate` steps "Refuse production dispatch from a non-main ref" and "Require staging to run this SHA first" (diff base `node tools/scripts/deploy-diff-base.mjs get --scope staging`) |
| 4   | Registry credentials present (production fails closed)                                                                               | `prepare` / `deploy-secrets-gate`                                                                                                                                                      |
| 5   | Migrations in this release are expand-only or carry the contract-phase marker                                                        | PR review + `pnpm check:migration-timeouts`                                                                                                                                            |
| 6   | Change window agreed; schools told about visible changes                                                                             | release ticket                                                                                                                                                                         |
| 7   | On-call and the release owner are named; rollback target revision noted (`helm history proctira-api-gateway -n proctira-production`) | release ticket                                                                                                                                                                         |
| 8   | First platform install only: the backup PVC exists before the release (`dr.backup.existingClaim`)                                    | `helm --wait` never sees a chart-created claim bind on a WaitForFirstConsumer StorageClass (EKS gp2/gp3); the rehearsal's first install timed out and `--atomic` removed it            |

## 2. Deploy (what the pipeline runs, in order)

| Order | Job                 | Runs                                                                                                                                                                                                                                                                                                                  | Stop condition                                                                                                    |
| ----- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1     | `build-images`      | build + push `<registry>/<ns>/proctira/<svc>:<sha7>-<timestamp>` with provenance `mode=max` + SBOM, then keyless `cosign sign` of the digest                                                                                                                                                                          | build or sign failure                                                                                             |
| 2     | `predeploy-backup`  | `bash tools/scripts/predeploy-backup.sh` (Job from the platform `pg-backup` CronJob)                                                                                                                                                                                                                                  | CronJob missing on a non-empty database (first install passes only with 0 application tables), Job failed/timeout |
| 3     | `migrate-database`  | `bash tools/scripts/run-target-database-migrations.sh` as `MIGRATOR_DATABASE_URL`                                                                                                                                                                                                                                     | role not NOSUPERUSER/NOBYPASSRLS, lock timeout, failed file                                                       |
| 4     | `runtime-role-gate` | `bash tools/scripts/assert-runtime-database-role.sh`, `bash tools/scripts/assert-runtime-schema-ready.sh`                                                                                                                                                                                                             | runtime role unsafe, schema behind the build                                                                      |
| 5     | `deploy`            | per service: resolve digest (`docker buildx imagetools inspect`), `cosign verify`, then `bash tools/scripts/deploy-service-helm.sh upgrade <svc>` (`helm upgrade --install --atomic --wait`, ExternalSecret on) and `kubectl rollout status`                                                                          | verify failure; `--atomic` rolls back a failed release                                                            |
| 6     | `deploy-platform`   | resolve + `cosign verify` the etl-worker, exam-document-worker and dr-tools digests, `bash tools/scripts/deploy-platform-helm.sh template` + `bash tools/scripts/check-phi-retention-secret-key.sh`, then `bash tools/scripts/deploy-platform-helm.sh upgrade` by digest (PRC-M255); DR CronJobs and workers verified | verify failure, missing `PLATFORM_EXISTING_SECRET`, render failure                                                |
| 7     | `record-diff-base`  | `node tools/scripts/deploy-diff-base.mjs record --scope <env> --sha <sha>`                                                                                                                                                                                                                                            | only after a full deploy                                                                                          |

Record the pre-deploy backup artifact from the `predeploy-backup` summary in the ticket.

## 3. Verify checklist (within 15 minutes of the deploy finishing)

| #   | Check                                                                             | Command / place                                                                                                                    |
| --- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1   | All Deployments rolled out                                                        | `kubectl -n proctira-production rollout status deployment/proctira-api-gateway --timeout=120s` (and `proctira-web`)                |
| 2   | Readiness from outside                                                            | `curl -fsS https://<api-host>/health/ready` returns 200                                                                            |
| 3   | Pods run the signed digest                                                        | `kubectl -n proctira-production get pods -l app.kubernetes.io/name=api-gateway -o jsonpath='{..image}'` matches the Deploy summary |
| 4   | ExternalSecret synced                                                             | `kubectl -n proctira-production get externalsecret` shows `SecretSynced`                                                           |
| 5   | No error-budget burn                                                              | SLO dashboard (PR (b)); alerts `ErrorBudgetBurnFast`, `ServiceErrorRateHigh` quiet                                                 |
| 6   | Smoke: login, one read and one write per journey (attendance, fees, report cards) | manual or the e2e smoke against staging                                                                                            |
| 7   | DR objects present                                                                | deploy-platform "Verify DR CronJobs and workers exist" step green                                                                  |

## 4. Rollback

Decide within 15 minutes of a failed verify. Schema is forward-only: N-1 images run on
N's schema (expand/contract).

| Situation                        | Action                                                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| App regression, schema fine      | Actions → **Rollback**: `environment`, `services=api-gateway,web`, `revision=0`, `dry_run=true` first (prints the helm argv), then `dry_run=false` |
| Need a specific known-good build | same, with `image_tag=<tag>`; the workflow runs `cosign verify` first (tags built before signing was added need `revision` instead)                |
| Workers / DR CronJobs            | `platform=true`, `services` empty, `revision=0` (or `image_tag`) → `bash tools/scripts/deploy-platform-helm.sh rollback`                           |
| Bad data from a migration        | stop writes, follow [database-migration-rollback §4](./database-migration-rollback.md) with the pre-deploy backup                                  |
| Production rollback              | dispatch from `main` (refused otherwise)                                                                                                           |

CLI: `gh workflow run rollback.yml --repo dbn1972/ProctiraErp --ref main -f environment=production -f services=api-gateway,web -f revision=0 -f dry_run=false`.

Break-glass without Actions (same argv as the workflow):

```bash
ENVIRONMENT=production REVISION=0 bash tools/scripts/deploy-service-helm.sh rollback api-gateway
DRY_RUN=1 ENVIRONMENT=production REVISION=0 bash tools/scripts/deploy-service-helm.sh rollback web   # print only
```

After a rollback: verify checklist §3 again, open an incident if users were affected, and
keep the failed SHA out of `main` until fixed (revert PR).

## 5. Rehearsal

Before go-live and before any major upgrade, run the production rehearsal on a throwaway
stack (`bash tools/scripts/prod-rehearsal/run.sh`, then `bash tools/scripts/prod-rehearsal/teardown.sh`).
Measured on 2026-11-30 (kind, N-1 `5e6d9713c9b5` → N `17217194dd96`, migrations 320-331 under
load, 2 gateway and 2 web pods): upgrade downtime 251 ms (2 of 1,671 probe requests failed,
never two probe ticks in a row; no failed write), rollback downtime 253 ms (`helm rollback`
38.5 s for both releases, image-tag rollback 19.0 s; the ExternalSecret and its Secret stayed).
Evidence: [`docs/operations/release-rehearsal.md`](../operations/release-rehearsal.md).
