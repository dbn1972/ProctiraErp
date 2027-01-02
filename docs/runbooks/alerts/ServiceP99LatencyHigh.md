# ServiceP99LatencyHigh

| Field       | Value                                                     |
| ----------- | --------------------------------------------------------- |
| Severity    | `critical`                                                |
| Team        | `engineering`                                             |
| Rule        | `infra/observability/alerts/latency.yml`, group `latency` |
| Fires after | `10m`                                                     |

```promql
histogram_quantile(
  0.99,
  sum by (service, le) (rate(http_request_duration_seconds_bucket[5m]))
) > 2
```

## Meaning

A service's p99 latency over 5 minutes has been above 2 s for 10 minutes. One
request in a hundred takes more than 2 seconds.

## Impact

Some requests are close to client or ingress timeouts; long requests also hold
database connections and can starve others.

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
   q 'topk(10, histogram_quantile(0.99, sum by (route, le) (rate(http_request_duration_seconds_bucket{service="api-gateway"}[5m]))))'
   ```
2. Saturation and scaling:
   ```bash
   q 'rate(process_cpu_seconds_total{service="api-gateway"}[5m])'
   q 'nodejs_eventloop_lag_seconds{service="api-gateway"}'
   kubectl -n "$NS" get hpa
   kubectl -n "$NS" top pods -l app.kubernetes.io/name=api-gateway
   ```
3. The database:

```bash
# OPERATOR_DATABASE_URL: the operator read-only role, provisioned outside the
# migrations (README.md, "Operator database access"). Do not paste query text
# that contains literal values into tickets or chat.
psql "$OPERATOR_DATABASE_URL" -c "select state, wait_event_type, count(*) from pg_stat_activity where datname = current_database() group by 1, 2 order by 3 desc"
psql "$OPERATOR_DATABASE_URL" -c "select pid, now() - query_start as age, wait_event_type, left(query, 60) as query from pg_stat_activity where state <> 'idle' and datname = current_database() order by age desc limit 10"
```

4. Did it start with a deploy?

```bash
# Did this start with a deploy? Compare the alert start time with the last revisions.
helm history proctira-api-gateway -n "$NS" --max 5
kubectl -n "$NS" rollout history deploy/proctira-api-gateway
```

## Mitigation

- One slow route: look for a missing index or an N+1 query in that module.
- Everything slow and CPU high: scale out (HPA) or roll back a regression. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Database waits: see [ServiceErrorRateCritical](ServiceErrorRateCritical.md) for the
  connection checks.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `ServiceP95LatencyHigh`
- `EventLoopLagHigh`
