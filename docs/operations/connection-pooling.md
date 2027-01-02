# Database connection pooling

**Owner:** platform / data. **Code:** `packages/shared/database/src/pg-pool.ts`
(node-pg pool), `packages/shared/database/src/client.ts` (Prisma).

## 1. Pools inside one process

Each Node process (gateway pod, worker pod) opens two kinds of pools:

| Pool           | Where                                         | Size per process                                          | Acquisition timeout                            |
| -------------- | --------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------- |
| Prisma client  | `client.ts` appends to `DATABASE_URL`         | `connection_limit=10` (unless the URL sets it)            | `pool_timeout=30` s                            |
| Shared node-pg | `getSharedPgPool` (one per connection string) | `PG_POOL_MAX` / `DATABASE_POOL_SIZE`, default 10, cap 100 | `PG_POOL_CONNECTION_TIMEOUT_MS`, default 10000 |

So a gateway pod holds **up to ~20 connections** to the primary with defaults
(more if a process uses a second connection string, e.g. `POSTGRES_READ_REPLICA_URL`).

## 2. Environment variables

| Variable                                        | Default | Effect                                                                                                                                     |
| ----------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `PG_POOL_MAX` (`DATABASE_POOL_SIZE`)            | 10      | max clients per shared node-pg pool (1–100)                                                                                                |
| `PG_POOL_IDLE_TIMEOUT_MS`                       | 30000   | close idle clients                                                                                                                         |
| `PG_POOL_CONNECTION_TIMEOUT_MS`                 | 10000   | fail acquisition instead of waiting forever                                                                                                |
| `PG_STATEMENT_TIMEOUT_MS`                       | 30000   | server-side `statement_timeout` per session (`0` disables)                                                                                 |
| `PG_QUERY_TIMEOUT_MS`                           | 30000   | client-side query timeout (`0` disables)                                                                                                   |
| `PG_IDLE_IN_TX_TIMEOUT_MS`                      | 60000   | server-side `idle_in_transaction_session_timeout` (`0` disables)                                                                           |
| `connection_limit`, `pool_timeout` (URL params) | 10, 30  | Prisma pool, set in `DATABASE_URL`                                                                                                         |
| `REPORT_CARD_WORKER_PREFETCH`                   | 2       | report-card jobs the gateway's in-process consumer runs at once; capped at `PG_POOL_MAX / 2` so jobs never hold the whole pool (PRT-T01-5) |
| `REPORT_CARD_STALE_SWEEP_MS`                    | 300000  | interval of the sweep that re-dispatches report-card jobs stuck in `processing` past the 15 min stale window (`0` disables; PRT-T01-6)     |

Set them per workload in the thin chart (`infrastructure/helm/proctira-service/values-<env>.yaml`
→ `env.PG_POOL_MAX`, …). Long-running workers (reports, ETL, privacy executor) that
legitimately run statements over 30 s must raise `PG_STATEMENT_TIMEOUT_MS` /
`PG_QUERY_TIMEOUT_MS` for that workload only (see `packages/shared/database/README.md`).

Migrations do not use these pools: `tools/scripts/migration-timeouts.sh` sets
`lock_timeout=5s` and `statement_timeout=30min` on the migrator sessions
([migration deploy procedure](./migration-deploy-procedure.md)).

## 3. Budget

```text
connections_needed = Σ over workloads ( max_replicas × per_pod_connections )
                   + migrator (1–2) + backup job (1) + admin/monitoring reserve (10)
must hold:          connections_needed ≤ max_connections − superuser_reserved_connections
```

Production defaults (HPA `maxReplicas: 12` in `values-production.yaml`, ~20 per pod):

| Workload              | Max pods | Per pod | Total     |
| --------------------- | -------- | ------- | --------- |
| api-gateway           | 12       | 20      | 240       |
| web (no DB)           | 12       | 0       | 0         |
| etl-worker            | 2        | 20      | 40        |
| exam-document-worker  | 2        | 10      | 20        |
| migrator, backup, ops | —        | —       | 15        |
| **Total**             |          |         | **≈ 315** |

`max_connections` must be at least ~350 with these defaults. On RDS the default
depends on instance memory; set it in the owner's parameter group.

## 4. When to add RDS Proxy or PgBouncer

Add a transaction-mode pooler in front of the primary when any of these holds:

- the budget above exceeds ~70 % of `max_connections` at `maxReplicas`;
- `PG_POOL_CONNECTION_TIMEOUT_MS` errors (`timeout exceeded when trying to connect`)
  or Prisma `P2024` (pool timeout) appear under load while the database CPU is low;
- HPA scale-out events cause connection storms (many new pods connecting at once).

Constraints: the repositories bind the tenant with `set_config('app.tenant_id', $1, true)`
inside a transaction (transaction-local; `grep -rn "set_config('app.tenant_id'"` shows the
call sites). Transaction-mode pooling is safe only while every request path does that;
a session-wide bind (`false`) behind a pooler would leak the tenant to the next client.
Audit the call sites before enabling a pooler. Prepared statements: run Prisma with
`pgbouncer=true` in the URL behind PgBouncer. RDS Proxy pins sessions that use
session-level `SET`; check the `DatabaseConnectionsCurrentlySessionPinned` metric after
enabling it.
