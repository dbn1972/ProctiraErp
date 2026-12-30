#!/usr/bin/env bash
# Leg "queue backlog": pause the T7 report-card consumer, then publish a backlog.
# The consumer runs inside the gateway, which also exports the lag gauge, so the gateway
# cannot be stopped. The broker cancels the consumer instead: the queue is deleted and
# re-declared at once (same arguments and binding) through the T7 RabbitMQ management API.
# The gateway's adapter ignores the broker's cancel (null delivery), so the consumer stays
# gone while the gateway keeps sampling the queue depth (checkQueue every 15 s).
# Expected alerts: QueueLagHigh (warning), QueueLagCritical (critical).
# Usage: leg-queue.sh inject | publish <n> | runbook | recover
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
Q='tenant.report-card-workers.task.tenant.*.report-card.generate'
QE="$(jq -rn --arg q "$Q" '$q|@uri')"
EX=proctira.events
BIND='tenant.*.report-card.generate'
qinfo() { rmq "${RMQ_MGMT}/api/queues/%2F/${QE}" | jq -c '{name, messages_ready, messages_unacknowledged, consumers}'; }
case "${1:?inject|publish|runbook|recover}" in
  inject)
    rmq "${RMQ_MGMT}/api/queues/%2F/${QE}" | jq '{arguments, durable, auto_delete}' >"${EV}/queue-before.json"
    rmq "${RMQ_MGMT}/api/queues/%2F/${QE}/bindings" | jq -c '[.[] | {source, routing_key}]' >>"${EV}/queue-before.json"
    mark queue inject "\"queue\":\"${Q}\",\"before\":$(qinfo)"
    rmq -X DELETE "${RMQ_MGMT}/api/queues/%2F/${QE}" -o /dev/null -w '%{http_code} '
    rmq -X PUT -H 'content-type: application/json' "${RMQ_MGMT}/api/queues/%2F/${QE}" \
      -d '{"durable":true,"auto_delete":false,"arguments":{"x-dead-letter-exchange":"dlx","x-max-priority":10}}' -o /dev/null -w '%{http_code} '
    rmq -X POST -H 'content-type: application/json' "${RMQ_MGMT}/api/bindings/%2F/e/${EX}/q/${QE}" \
      -d "{\"routing_key\":\"${BIND}\"}" -o /dev/null -w '%{http_code}\n'
    sleep 20
    mark queue consumer-paused "\"after\":$(qinfo)"
    ;;
  publish)
    n="${2:?count}"
    mark queue publish-start "\"count\":${n}"
    RMQ_USER="$(sec compose.env RABBITMQ_DEFAULT_USER)" RMQ_PASS="$(sec compose.env RABBITMQ_DEFAULT_PASS)" \
      systemd-run --user --scope --unit prt1217-t07-publish -p MemoryMax=256M -p CPUQuota=30% \
      node "${L}/tooling/publish.mjs" "$n" "${EV}/queue-publish.json"
    mark queue publish-done "\"result\":$(cat "${EV}/queue-publish.json"),\"queue\":$(qinfo)"
    ;;
  runbook)
    # docs/runbooks/alerts/QueueLagCritical.md "Diagnosis", lane names.
    q() { curl -sG "$PROM/api/v1/query" --data-urlencode "query=$1" | jq -c '.data.result[] | {metric, value: .value[1]}'; }
    {
      echo "### 1. topics and movement"
      q 'max by (service, topic) (slo_queue_lag_messages)'
      q 'sum by (service, type, disposition) (rate(queue_delivery_failures_total[15m]))'
      echo "### 2. broker view (rabbitmqctl list_queues in the T7 rabbitmq container)"
      docker exec prt1217-t07-rabbitmq-1 rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
      echo "### 3. consumer pods and their queue log lines"
      kt get pods -l app.kubernetes.io/name=api-gateway
      kt logs -l app.kubernetes.io/name=api-gateway --since=15m --tail=-1 |
        grep -E 'queue delivery (failed; retrying|dead-lettered)|rabbitmq (connection|reconnect)' | tail -n 20
      echo "(end of step 3 grep)"
    } >"${EV}/queue-runbook-diagnosis.txt" 2>&1
    mark queue runbook-diagnosis
    ;;
  recover)
    # Runbook Mitigation: "Consumers missing ...: fix them first (see ServiceDown)" ->
    # ServiceDown "Hung process": replace the pod. With 1 replica a rollout restart keeps
    # one pod serving (maxUnavailable 0) while the new pod re-attaches every consumer.
    mark queue recover "\"queue\":$(qinfo)"
    kt rollout restart deploy/proctira-api-gateway
    kt rollout status deploy/proctira-api-gateway --timeout=600s
    mark queue gateway-restarted "\"queue\":$(qinfo)"
    for ((i = 0; i < 180; i++)); do
      r="$(rmq "${RMQ_MGMT}/api/queues/%2F/${QE}" | jq -r '.messages_ready')"
      [[ "$r" == 0 ]] && break
      sleep 5
    done
    mark queue drained "\"queue\":$(qinfo)"
    ;;
esac
