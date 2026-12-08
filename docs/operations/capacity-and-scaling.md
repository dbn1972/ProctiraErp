# Capacity and scaling notes

**Owner:** platform / SRE. **Sources:** `infrastructure/helm/proctira-service/values-production.yaml`,
[connection pooling](./connection-pooling.md), release rehearsal and load smoke
([release-rehearsal](./release-rehearsal.md)).

## 1. What production scales today

| Setting (thin chart, production)                | Value                               |
| ----------------------------------------------- | ----------------------------------- |
| `replicaCount`                                  | 3 (HPA takes over)                  |
| `autoscaling.minReplicas` / `maxReplicas`       | 3 / 12                              |
| `autoscaling.targetCPUUtilizationPercentage`    | 70                                  |
| `autoscaling.targetMemoryUtilizationPercentage` | 80                                  |
| `resources.requests`                            | cpu 200m, memory 512Mi              |
| `resources.limits`                              | cpu 1, memory 1Gi                   |
| `podDisruptionBudget.minAvailable`              | 2                                   |
| Rollout                                         | RollingUpdate `maxUnavailable: 0`   |
| `topologySpreadConstraints`                     | zone and hostname, `ScheduleAnyway` |

The same values apply to every thin-chart service (api-gateway, web, registration-portal,
…); per-service overrides go into `values-production.yaml` only when measured.

## 2. Measured numbers (fill from the release rehearsal)

| Measurement                                     | Value                                                                  | Source                                           |
| ----------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------ |
| k6 smoke, 5 VUs × 60 s, p95 `http_req_duration` | 226.9 ms (run 1), 173.4 ms (run 2)                                     | R6 / [release-rehearsal](./release-rehearsal.md) |
| k6 smoke, failed checks                         | 0 of 312 (run 2); run 1 crossed `bulk_attendance_latency` p95 < 500 ms | R6                                               |
| Steady probe 10 min, error rate                 | 0 (8,031 requests over 11 min 9 s)                                     | R6 probe                                         |
| Upgrade N-1 → N downtime (longest failed run)   | 251 ms (2 of 1,671 requests failed)                                    | R3 probe                                         |
| Rollback downtime                               | 253 ms (7 of 1,470 requests failed)                                    | R4 probe                                         |
| N migrations while N-1 serves                   | about 12,000 ms (320-331), lock-timeout hits 0                         | R3                                               |
| Restore of the production-like dump             | RTO 68.3 s, dump 77.1 MB                                               | R5                                               |

The rehearsal runs on one kind node with 2 gateway pods and small requests, so these
numbers are a floor for correctness (no errors, no downtime), not a throughput
benchmark. The full 1,000-VU profile (`K6_PROFILE=load`, the default in
`tools/load-test/k6-script.js`) needs a staging stack sized like production.

## 3. Database connections

With defaults each gateway pod opens up to ~20 connections; at `maxReplicas: 12` the
platform needs about 315 connections (table in [connection pooling](./connection-pooling.md#3-budget)).
Raising `maxReplicas` or `PG_POOL_MAX` without raising `max_connections` (or adding a
pooler) turns a traffic spike into connection errors. Re-run the budget whenever either
changes.

## 4. Scaling triggers

| Signal (alert in `infra/observability/alerts/`, runbooks in `docs/runbooks/alerts/README.md`)                                                                 | Action                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ProcessCPUHigh` sustained while HPA is at `maxReplicas`                                                                                                      | raise `maxReplicas` (check the connection budget first) or the CPU limit                                                    |
| `ProcessMemoryHigh` / OOMKilled restarts                                                                                                                      | raise the memory request and limit together; look for a leak first (heap snapshot)                                          |
| `EventLoopLagHigh` with low CPU                                                                                                                               | a blocking call in the request path; profile before scaling                                                                 |
| `ServiceP95LatencyHigh` with DB CPU high                                                                                                                      | database is the bottleneck: slow-query log, indexes, read replica (`POSTGRES_READ_REPLICA_URL`), larger instance            |
| `ServiceP95LatencyHigh` with pool timeouts                                                                                                                    | connection budget / pooler ([connection pooling §4](./connection-pooling.md#4-when-to-add-rds-proxy-or-pgbouncer))          |
| Queue depth / lag or dead-letter alerts (`RabbitMQQueueDepth*` / `RabbitMQDeadLetterGrowing` on main; `QueueLag*` / `QueueDeadLetterDeliveries` after PR (b)) | scale the consuming worker (platform chart `etlWorker` / `examDocumentWorker` replicas); fix poison messages before scaling |
| `ErrorBudgetBurnFast`                                                                                                                                         | incident first ([incident response](../runbooks/incident-response.md)); scaling is a mitigation, not the fix                |

PR (b) adds the journey SLO alerts and replaces the broker-exporter queue alerts; the
per-alert runbooks are in `docs/runbooks/alerts/`.

## 5. Planning figures

- Peak load in schools is predictable: attendance marking 08:00–10:00 local time,
  results days, fee due dates. Pre-scale with `minReplicas` the day before a results
  release instead of relying on HPA warm-up.
- Attendance grows by students × school days: 2,000 students ≈ 360,000 rows a year.
  The rehearsal dataset (10,000 students, ~1.8 M attendance rows) is the reference for
  dump size and restore time; re-measure the restore when production passes ~5× that.
- Keep PDB `minAvailable` below replicas so node drains can proceed (2 with 3+ replicas).
