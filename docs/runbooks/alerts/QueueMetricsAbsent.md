# QueueMetricsAbsent

| Field       | Value                                                         |
| ----------- | ------------------------------------------------------------- |
| Severity    | `warning`                                                     |
| Team        | `ops`                                                         |
| Rule        | `infra/observability/alerts/queue_lag.yml`, group `queue_lag` |
| Fires after | `30m`                                                         |

```promql
absent(slo_queue_lag_messages{service="api-gateway"})
and on () (count(up{service="api-gateway"} == 1) > 0)
```

## Meaning

api-gateway is being scraped (`up == 1`) but has exported no
`slo_queue_lag_messages` series for 30 minutes. The gauge appears only when the
gateway consumes a queue, which needs `QUEUE_BACKEND` or `RABBITMQ_URL`. Without it,
`QueueLagHigh` and `QueueLagCritical` cannot fire (PRC-M312).

## Impact

No user impact by itself, but queue monitoring is blind. In production it also
means report cards are not generated through the durable queue.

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

1. Is the queue backend configured? (prints set/unset, never the value)
   ```bash
   kubectl -n "$NS" exec deploy/proctira-api-gateway -- sh -c \
     'for v in QUEUE_BACKEND RABBITMQ_URL; do if [ -n "$(printenv "$v")" ]; then echo "$v set"; else echo "$v unset"; fi; done'
   ```
2. Does the gateway export the series? (the token stays inside the container)
   ```bash
   kubectl -n "$NS" exec deploy/proctira-api-gateway -- sh -c \
     'curl -s -H "Authorization: Bearer $METRICS_BEARER_TOKEN" http://127.0.0.1:3000/metrics | grep -c "^slo_queue_lag_messages"'
   ```
3. Did the broker connection fail at boot? Look for RabbitMQ connection errors in
   the gateway log.

## Mitigation

- Production without a queue backend is a configuration error: set
  `RABBITMQ_URL` (secret manager) and `QUEUE_BACKEND=rabbitmq` for the gateway and
  redeploy.
- Broker unreachable: restore connectivity; the adapter reconnects with backoff
  (PRC-M364).
- A deliberately queue-less environment (local dev): silence this alert in
  Alertmanager for that environment rather than deleting the rule.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `QueueLagHigh`
- `GatewayScrapeAbsent`
