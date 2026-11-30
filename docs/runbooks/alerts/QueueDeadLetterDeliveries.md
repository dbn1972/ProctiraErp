# QueueDeadLetterDeliveries

| Field       | Value                                                         |
| ----------- | ------------------------------------------------------------- |
| Severity    | `warning`                                                     |
| Team        | `engineering`                                                 |
| Rule        | `infra/observability/alerts/queue_lag.yml`, group `queue_lag` |
| Fires after | `5m`                                                          |

```promql
sum by (service, type) (rate(queue_delivery_failures_total{disposition="dead-letter"}[15m])) > 0
```

## Meaning

The service moved messages of a type to the dead-letter queue in the last 15
minutes (`queue_delivery_failures_total{disposition="dead-letter"}`). A message is
dead-lettered after its retries are used up or when it cannot be processed at all.

## Impact

Those jobs (for example report card generation for a class) will not run until
someone inspects and replays them.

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

1. Which message types:
   ```bash
   q 'sum by (service, type) (increase(queue_delivery_failures_total{disposition="dead-letter"}[1h]))'
   ```
2. The consumer's error for those messages. The adapter logs each one as
   `queue delivery dead-lettered` with the message type and retry count:
   ```bash
   kubectl -n "$NS" logs -l app.kubernetes.io/name=api-gateway --since=30m --tail=-1 \
     | grep -E 'queue delivery (dead-lettered|failed; retrying)' | tail -n 20
   ```
3. The dead-letter queue. The adapter declares `<RABBITMQ_DLX>.dlq`, by default
   `dlx.dlq`:
   ```bash
   docker compose exec rabbitmq rabbitmqctl list_queues name messages | grep '\.dlq'
   ```
   Inspect messages in the RabbitMQ management UI (compose: http://127.0.0.1:15672,
   Queues → `dlx.dlq` → Get messages, Ack mode "Nack message requeue true"). Message
   bodies can contain student data: do not paste them into tickets or chat.

## Mitigation

- Fix the cause (a bug for one message shape, or a dependency that was down).
- Then replay: move the messages from `dlx.dlq` back to the work exchange with the
  management UI's "Move messages" (shovel plugin) or re-trigger the job from the
  application (for report cards, generate again for the affected class).
- Do not purge the dead-letter queue without the module owner's agreement.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `QueueLagHigh`
- [queue-delay-dlq-migration.md](../queue-delay-dlq-migration.md)
