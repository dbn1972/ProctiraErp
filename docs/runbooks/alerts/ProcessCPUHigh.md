# ProcessCPUHigh

| Field       | Value                                                           |
| ----------- | --------------------------------------------------------------- |
| Severity    | `warning`                                                       |
| Team        | `ops`                                                           |
| Rule        | `infra/observability/alerts/saturation.yml`, group `saturation` |
| Fires after | `5m`                                                            |

```promql
rate(process_cpu_seconds_total[5m]) > 0.85
```

## Meaning

A process has used more than 0.85 CPU cores (`rate(process_cpu_seconds_total[5m])`)
for 5 minutes. Node.js runs JavaScript on one core, so this is close to the ceiling
for one replica.

## Impact

Requests queue behind the busy event loop; latency rises and probes can start
failing.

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
q 'rate(process_cpu_seconds_total[5m]) > 0.5'
q 'topk(10, sum by (route) (rate(http_requests_total{service="api-gateway"}[5m])))'
kubectl -n "$NS" get hpa
kubectl -n "$NS" top pods -l app.kubernetes.io/name=api-gateway
```

A rise in one route's request rate (a bulk import, a scraper, a retry storm) or a
deploy that made one route expensive are the usual causes.

## Mitigation

- Traffic growth: let the HPA scale; if it is at `maxReplicas`, raise it in the
  environment values file through a deploy.
- One abusive client: block it at the ingress or WAF.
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

- `EventLoopLagHigh`
- `ServiceP95LatencyHigh`
