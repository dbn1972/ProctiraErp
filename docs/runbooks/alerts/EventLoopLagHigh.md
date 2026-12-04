# EventLoopLagHigh

| Field       | Value                                                           |
| ----------- | --------------------------------------------------------------- |
| Severity    | `warning`                                                       |
| Team        | `engineering`                                                   |
| Rule        | `infra/observability/alerts/saturation.yml`, group `saturation` |
| Fires after | `5m`                                                            |

```promql
nodejs_eventloop_lag_seconds > 0.1
```

## Meaning

The Node.js event loop lag (`nodejs_eventloop_lag_seconds`) has been above
100 ms for 5 minutes. Synchronous work is blocking the process.

## Impact

Every request on that replica waits behind the blocking work, including health
probes, so readiness can flap.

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

```bash
q 'nodejs_eventloop_lag_seconds > 0.05'
q 'rate(process_cpu_seconds_total[5m])'
q 'topk(5, histogram_quantile(0.99, sum by (route, le) (rate(http_request_duration_seconds_bucket{service="api-gateway"}[5m]))))'
```

High lag with high CPU: CPU-bound work (large JSON, CSV or PDF generation in-process,
bcrypt). High lag with low CPU: synchronous file or crypto calls.

## Mitigation

- Find the route from the p99 query and move the heavy work to the queue
  workers or paginate it.
- Scale out to spread the load while the fix is made.
- Regression: roll back. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `ProcessCPUHigh`
- `ServiceP99LatencyHigh`
