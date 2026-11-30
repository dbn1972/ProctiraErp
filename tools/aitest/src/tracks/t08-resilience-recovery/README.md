# t08 resilience and recovery drills

Chaos drills and a backup/restore drill on a **throwaway** aitest stack. Every
container action goes through the foundation `composeExec`, which pins the call
to this stack's `proctira-aitest-*` compose project and refuses any other
(`proctira-uatenv`, `proctira-staging`, `proctira-erp`, ...). Gateway faults use
the foundation `stopService`/`startService` (process group, PID + start time
owned). Never run raw `docker kill/stop/rm` against container names.

## Run

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t08-resilience-recovery --out <dir>
```

`aitest run` brings up the stack from `suite.json` (full profile, two gateway
processes, `etl-worker`, `exam-document-worker`, Keycloak, and the toxiproxy
overlay), runs `resilience.aitest.ts`, and tears everything down (containers,
volumes, state dir). About 25 minutes end to end (23 min measured on
2026-11-29: bring-up, 14 drills, restore drill).

Development switches (exported by the caller, they win over suite defaults):

- `AITEST_T08_DRILLS=chaos:postgres:kill,redis` runs drills whose id equals or
  contains a listed part; `none` runs no chaos drill.
- `AITEST_T08_RESTORE=0` skips the destructive backup/restore drill.
- `--keep-stack` / `--reuse-state-file <state.json>` keep and reuse one stack.

Operator restore drill on a kept stack (for example after loading a
production-sized synthetic dataset), the same code as the suite's last case:

```bash
AITEST_STACK_STATE=<stateDir>/proctira-aitest-t08-resilience-recovery/state.json \
AITEST_OUT_DIR=<dir> node --import tsx tools/aitest/src/tracks/t08-resilience-recovery/backup-restore.ts
```

## Where it keeps running

Weekly in `.github/workflows/aitest-scheduled.yml` (Saturday 02:30 UTC), picked
up from `suite.json` (`cadence: ["weekly"]`). Not nightly: the full stack and
the destructive restore take about 25 minutes and need the whole 50-port block.
`pending-fix` cases do not fail the leg; any `fail` does.

## Stack shape

`toxiproxy.compose.yml` adds one toxiproxy (image pinned by digest) to the same
project. The datastores stop publishing their client ports and toxiproxy
publishes the same host ports (`POSTGRES_PORT`, `REDIS_PORT`, `KAFKA_PORT`,
`RABBITMQ_PORT`, `MINIO_API_PORT`, `KEYCLOAK_PORT`) from `toxiproxy.json`, so
gateways, workers, migrations, seeds and the suite reach every datastore
through a proxy with no URL or secret change. Toxics are added with
`compose exec toxiproxy /toxiproxy-cli` (no API port published). The RabbitMQ
management port stays direct so the outbox probe can read the broker while its
client link is degraded.

## Drills (`drills.ts`)

| Drill                                                 | Fault                                         | Readiness expected during the fault                                  |
| ----------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| `chaos:gateway2:sigkill` / `:sigterm`                 | gateway instance 2 killed / stopped           | gateway 1 stays ready and keeps writing                              |
| `chaos:postgres:kill` / `:stop` / `:pause`            | container SIGKILL / clean stop / freeze       | 503                                                                  |
| `chaos:redis:kill`                                    | container SIGKILL (AOF volume kept)           | 503                                                                  |
| `chaos:rabbitmq:kill`                                 | broker down 60 s                              | 200; outbox rows delivered after heal                                |
| `chaos:kafka:kill`                                    | broker down                                   | 200 (Kafka is not on the gateway path with `QUEUE_BACKEND=rabbitmq`) |
| `chaos:keycloak:kill`                                 | IdP down 45 s                                 | 200; issued tokens keep working; sign-in fails as unavailable        |
| `net:postgres:latency` / `:bandwidth` / `:reset_peer` | 2 s latency / 8 KB/s / every connection reset | not asserted / not asserted / 503                                    |
| `net:redis:timeout`                                   | black hole (data dropped, sockets open)       | 503                                                                  |
| `net:rabbitmq:timeout`                                | black hole                                    | 200; outbox rows delivered after heal                                |

Each drill runs marked writes (circulars as the Keycloak tenant admin, fee
invoices as the bursar, tenant S; the marker is also the Idempotency-Key)
on both gateways, plus `/health/live` and `/health/ready` sampling every
second, and records:

- `:graceful` - every answer from a gateway meant to serve, during the fault and recovery, is a 2xx/4xx or a JSON 5xx that leaks no stack frame, source path, driver error code, internal host:port, connection string or ORM message (`graceful.ts`; the development-mode `message` of an INTERNAL_ERROR body is exempt because production replaces it); no request hangs past the 45 s client timeout (pool acquisition 10 s + query 30 s).
- `:auth-not-misreported` - no write with a valid token is answered 401/403 while a dependency is down.
- `:no-false-failure` - no write answered 4xx was committed anyway.
- `:no-crash` - every gateway and worker process survives the fault.
- `:liveness` - `/health/live` stays 200.
- `:readiness` - as in the table (`/health/ready` probes Postgres and Redis only, `apps/api-gateway/src/plugins/health.ts`).
- `:availability` - writes keep succeeding when the dependency is not on the write path.
- `:recovery` - from the moment the fault is removed, every gateway is ready and accepts a write within 120 s.
- `:no-loss` - no acknowledged (2xx) marker is missing (`ledger.ts`).
- `:replay-exactly-once` - every write that never got a 2xx is replayed with the same key (a 409 in-flight conflict is retried for one idempotency lock TTL, 60 s, plus margin); afterwards every marker is stored exactly once.
- `:outbox` - probe rows written to `transactional_outbox` like the domain writers (runtime role, tenant GUC) before and during the fault are all published by the gateway's own relay and delivered to a probe queue bound on `proctira.events` (`outbox.ts`).
- `:login-graceful` / `:login-recovery` - `POST /api/v1/auth/password` while Keycloak is down answers 502/503/504 JSON, and works again after.
- `:worker-recovery:<worker>` - worker `/health/ready` comes back.

## Backup and restore (`backup-restore.ts`)

Backup role per `docs/BACKUP_RESTORE.md` §3.5, marked writes, tenant snapshot,
`tools/scripts/pg-backup.sh`, more marked writes, then the Postgres container
**and its volume** are destroyed (`compose down -v postgres`, this project
only). A fresh Postgres of the same project is restored with
`tools/scripts/pg-restore.sh` and the §3.5 post-restore step
`apply-runtime-table-privileges.sh` as the migrator. Cases check the scripts,
snapshot parity (non-volatile tenant tables of S), the pre-backup markers,
whether the gateways recover without a restart, a write on each gateway, and
that the migrator can still run the schema path. RTO (loss -> every gateway
ready and writing) and RPO (acknowledged writes lost) are written to
`rto-rpo.md`/`rto-rpo.json` next to every documented target (`rto.ts`); the
shipped single-node posture (RPO <= 24 h, RTO <= 4 h) is asserted. A small
synthetic database gives a lower bound for RTO, not a production figure.

## Defects

A failing correct-behaviour assertion becomes a finding in the track folder
(`P/t08-resilience-recovery/findings.csv`), its case ids go into
`pending-fixes.json` (the case still runs and reports `pending-fix`), and
`P/t08-resilience-recovery/patches/<finding id>.patch` removes them again once
the fix merges.

## Unit tests (PR CI)

`drills.test.ts` (catalogue, toxics, overlay shape and project guard),
`ledger.test.ts` (ledger verdicts, graceful-error rules, error classification,
outbox verdict), `rto.test.ts` (RTO/RPO arithmetic, target table, drift guard
against `docs/BACKUP_RESTORE.md` §2).
