# EndpointProbesAbsent

| Field       | Value                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| Severity    | `warning`                                                                 |
| Team        | `ops`                                                                     |
| Rule        | `infra/observability/alerts/endpoint_probes.yml`, group `endpoint_probes` |
| Fires after | `30m`                                                                     |

```promql
absent(probe_success{job="blackbox-ingress"}) and on () (count(up{job="kube-state-metrics"} == 1) > 0)
```

## Meaning

Prometheus monitors a Kubernetes cluster (it scrapes kube-state-metrics) but has no
result from the `blackbox-ingress` probe job. Either the job finds no Ingress with
`prometheus.io/probe: "true"`, Prometheus may not list Ingresses, or
blackbox-exporter is not reachable.

## Impact

No alert fires for an expired certificate or a public endpoint failure
(`EndpointProbeFailing`, `TLSCertificateExpiryCritical`, `TLSCertificateExpiringSoon`).

## Diagnosis

```bash
# Kubernetes: port-forward your Prometheus service to 9090 first.
PROM_URL=http://127.0.0.1:9090
curl -sG "$PROM_URL/api/v1/targets" --data-urlencode 'state=any' \
  | jq -c '.data.activeTargets[] | select(.scrapePool=="blackbox-ingress") | {instance: .labels.instance, health, lastError}'
curl -s "$PROM_URL/api/v1/targets?state=dropped" | jq '[.data.droppedTargets[] | select(.discoveredLabels.job=="blackbox-ingress")] | length'
kubectl get ingress -A -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,PROBE:.metadata.annotations.prometheus\\.io/probe
kubectl -n monitoring get svc blackbox-exporter
```

- No active target and no dropped target: Prometheus cannot list Ingresses (RBAC) or
  the job is missing from its config.
- Dropped targets only: no Ingress carries `prometheus.io/probe: "true"` (the chart
  sets it when `ingress.enabled` and a host are set).
- Active targets with `health: down`: Prometheus cannot reach the exporter.

## Mitigation

Install or fix blackbox-exporter and the probe job as described in
`infra/observability/README.md`, "Endpoint and certificate probes". The alert
resolves when the first probe result arrives.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `EndpointProbeFailing`
- `TLSCertificateExpiryCritical`
