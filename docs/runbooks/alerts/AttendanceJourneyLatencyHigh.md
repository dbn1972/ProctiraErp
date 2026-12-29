# AttendanceJourneyLatencyHigh

| Field       | Value                                                                 |
| ----------- | --------------------------------------------------------------------- |
| Severity    | `warning`                                                             |
| Team        | `engineering`                                                         |
| Rule        | `infra/observability/alerts/journeys.yml`, group `journey_attendance` |
| Fires after | `15m`                                                                 |

```promql
journey:attendance:latency_p95:rate5m > 1
```

## Meaning

The 95th percentile latency of the attendance write journey (`POST|PUT|PATCH|DELETE /api/v1/attendance/**` except `/api/v1/attendance/reports/**`) has been above
its 1 s objective for 15 minutes, measured on api-gateway's
`http_request_duration_seconds_bucket` (recording rule
`journey:attendance:latency_p95:rate5m`).

## Impact

Teachers cannot save registers (single, bulk or staff punch), regularisation or leave requests, so attendance reports and absence thresholds for the day are incomplete. The heaviest load is the morning registration window. Slow rather than failing: users wait, retry, and may submit twice.

## Diagnosis

Set these once per shell. Commands only print names, counts and status codes,
never secret values.

```bash
NS=proctira-production            # or proctira-staging
# Compose stack: Prometheus listens on 127.0.0.1:9090. Kubernetes: port-forward
# your Prometheus service to 9090 first.
PROM_URL=http://127.0.0.1:9090
q() { curl -sG "$PROM_URL/api/v1/query" --data-urlencode "query=$1" | jq -c '.data.result[] | {metric, value: .value[1]}'; }
```

1. Which routes are slow:
   ```bash
   q 'histogram_quantile(0.95, sum by (route, le) (rate(http_request_duration_seconds_bucket{service="api-gateway",route=~"/api/v1/attendance/.+",route!~"/api/v1/attendance/reports/.+",method=~"POST|PUT|PATCH|DELETE"}[5m])))'
   q 'sum by (route) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/attendance/.+",route!~"/api/v1/attendance/reports/.+",method=~"POST|PUT|PATCH|DELETE"}[5m]))'
   ```
2. Is the gateway saturated? Check `ProcessCPUHigh` and `EventLoopLagHigh`, and
   the autoscaler:
   ```bash
   q 'rate(process_cpu_seconds_total{service="api-gateway"}[5m])'
   q 'nodejs_eventloop_lag_seconds{service="api-gateway"}'
   kubectl -n "$NS" get hpa
   kubectl -n "$NS" top pods -l app.kubernetes.io/name=api-gateway
   ```
3. Is the database slow?

```bash
# OPERATOR_DATABASE_URL: the operator read-only role, provisioned outside the
# migrations (README.md, "Operator database access"). Do not paste query text
# that contains literal values into tickets or chat.
psql "$OPERATOR_DATABASE_URL" -c "select state, wait_event_type, count(*) from pg_stat_activity where datname = current_database() group by 1, 2 order by 3 desc"
psql "$OPERATOR_DATABASE_URL" -c "select pid, now() - query_start as age, wait_event_type, left(query, 60) as query from pg_stat_activity where state <> 'idle' and datname = current_database() order by age desc limit 10"
```

4. Journey dependencies:

- **Postgres.** Attendance rows, RLS policies, and the holiday calendar lookup
  that leave approval uses (PRC-M173). Bulk marking writes many rows in one
  transaction, so lock waits show up here first (see the database activity check).

5. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- Started with a deploy: roll back first, investigate after. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Lock waits on attendance tables: find the blocking transaction in
  `pg_stat_activity` (`wait_event_type = 'Lock'`). A long bulk import or a migration
  holding locks is the usual cause; let it finish or cancel it with
  `select pg_cancel_backend(<pid>)` after confirming with its owner.
- If only `/api/v1/attendance/student/bulk` fails, ask schools to mark single
  sections until it is fixed; single-student writes use a smaller transaction.
- After mitigation, watch `journey:attendance:error_ratio:rate5m` return below the
  threshold; the alert resolves on its own.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `AttendanceJourneyBurnRateFast`
- `ServiceErrorRateHigh`, `ErrorBudgetBurnFast`
- [SLI_SLO_CATALOG.md](../../observability/SLI_SLO_CATALOG.md)
- Dashboard: Grafana **ProctiraERP — Journeys** (`proctira-journeys`)
