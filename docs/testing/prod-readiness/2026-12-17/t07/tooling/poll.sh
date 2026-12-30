#!/usr/bin/env bash
# Every 5 s: Prometheus alert states and Alertmanager active alerts -> evidence/poll.jsonl.
# Usage: poll.sh (runs until killed; started in a prt1217-t07-poll user scope).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
while true; do
  ts="$(utc)" ms="$(now_ms)"
  pa="$(curl -s -m 4 "${PROM}/api/v1/alerts" | jq -c '[.data.alerts[]? | {a: .labels.alertname, s: .state, since: .activeAt, svc: .labels.service, topic: .labels.topic, job_name: .labels.job_name, dep: .labels.deployment, v: .value}]' 2>/dev/null || echo null)"
  aa="$(curl -s -m 4 "${AM}/api/v2/alerts" | jq -c '[.[]? | {a: .labels.alertname, st: .status.state, startsAt, receivers: [.receivers[].name]}]' 2>/dev/null || echo null)"
  printf '{"at":"%s","ms":%s,"prom":%s,"am":%s}\n' "$ts" "$ms" "${pa:-null}" "${aa:-null}" >>"${EV}/poll.jsonl"
  sleep 5
done
