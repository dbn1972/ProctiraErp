# AttendanceJourneyBurnRateFast

| Field       | Value                                                                 |
| ----------- | --------------------------------------------------------------------- |
| Severity    | `critical`                                                            |
| Team        | `engineering`                                                         |
| Rule        | `infra/observability/alerts/journeys.yml`, group `journey_attendance` |
| Fires after | `2m`                                                                  |

```promql
journey:attendance:error_ratio:rate5m > (14.4 * 0.005)
and journey:attendance:error_ratio:rate1h > (14.4 * 0.005)
and journey:attendance:requests:rate1h > (60 / 3600)
```

## Meaning

The attendance write journey (`POST|PUT|PATCH|DELETE /api/v1/attendance/**` except `/api/v1/attendance/reports/**`) is spending its 99.5% 30-day error budget
at more than 14.4 times the sustainable rate, on both the 5-minute and the 1-hour
windows, with at least 60 requests in the last hour. At this rate the whole monthly
budget is gone in about two days. Error = a 5xx response at api-gateway; 4xx does
not count.

## Impact

Teachers cannot save registers (single, bulk or staff punch), regularisation or leave requests, so attendance reports and absence thresholds for the day are incomplete. The heaviest load is the morning registration window.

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

1. Which routes and status codes fail:
   ```bash
   q 'sum by (route, method, status_code) (rate(http_requests_total{service="api-gateway",route=~"/api/v1/attendance/.+",route!~"/api/v1/attendance/reports/.+",method=~"POST|PUT|PATCH|DELETE",status_code=~"5.."}[15m]))'
   q 'journey:attendance:error_ratio:rate5m'
   q 'journey:attendance:error_ratio:rate1h'
   q 'journey:attendance:error_ratio:rate6h'
   ```
2. The failing requests in the gateway log:

```bash
# Kubernetes: 5xx responses the gateway logged in the last 15 minutes ("request failed").
kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 --prefix \
  | grep '"statusCode":5' | tail -n 50
# Compose (repository root):
docker compose logs --since 15m api-gateway | grep '"statusCode":5' | tail -n 50
```

3. Gateway readiness and the database:

```bash
# Readiness reports the persistence mode and the database probe result.
kubectl -n "$NS" exec deploy/proctira-api-gateway -- \
  curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
# Compose:
curl -s -w '\nHTTP %{http_code}\n' http://127.0.0.1:3000/health/ready
```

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

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `AttendanceJourneyBurnRateSlow`
- `AttendanceJourneyLatencyHigh`
- `ServiceErrorRateHigh`, `ErrorBudgetBurnFast`
- [SLI_SLO_CATALOG.md](../../observability/SLI_SLO_CATALOG.md)
- Dashboard: Grafana **ProctiraERP — Journeys** (`proctira-journeys`)
