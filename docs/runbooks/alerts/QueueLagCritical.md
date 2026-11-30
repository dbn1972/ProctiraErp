# QueueLagCritical

| Field       | Value                                                         |
| ----------- | ------------------------------------------------------------- |
| Severity    | `critical`                                                    |
| Team        | `ops`                                                         |
| Rule        | `infra/observability/alerts/queue_lag.yml`, group `queue_lag` |
| Fires after | `10m`                                                         |

```promql
max by (service, topic) (slo_queue_lag_messages) > 5000
```

## Meaning

More than 5000 ready messages for 10 minutes on a consumed queue.

## Impact

Report card generation (or the queue's other work) is badly delayed; schools
see "pending" for a long time. The broker may approach its memory or disk alarm.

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

1. Which topics and how fast it moves:
   ```bash
   q 'max by (service, topic) (slo_queue_lag_messages)'
   q 'sum by (service, type, disposition) (rate(queue_delivery_failures_total[15m]))'
   ```
2. The broker's own view. Compose:
   ```bash
   docker compose exec rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
   ```
   Amazon MQ (production): the queue's `MessageReadyCount` and `ConsumerCount` in the
   provider's metrics console. `consumers = 0` means no consumer is attached.
3. The consumer and its failures. The gateway consumes the report-card queue; its
   adapter logs `queue delivery failed; retrying` and `queue delivery dead-lettered`:
   ```bash
   kubectl -n "$NS" get pods -l app.kubernetes.io/name=api-gateway
   kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 \
     | grep -E 'queue delivery (failed; retrying|dead-lettered)|rabbitmq (connection|reconnect)' | tail -n 20
   ```
   The exam document worker (`tenant.*.exam.document.generate`) has no `/metrics`, so
   its backlog appears only in the broker's view above.

## Mitigation

- Consumers missing or crash-looping: fix them first (see
  [ServiceDown](ServiceDown.md)).
- Consumers healthy but slow: a burst after results are published drains on its own;
  watch the lag fall. If it keeps rising, add consumer replicas.
- Many retries (`disposition="retry"`): a dependency of the consumer is failing;
  fix it rather than scaling.
- If the broker raises a memory or disk alarm, publishers block: free broker resources
  (Amazon MQ: scale the broker instance) before anything else.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `QueueLagHigh`
- `QueueDeadLetterDeliveries`
