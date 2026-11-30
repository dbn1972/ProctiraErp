# ProcessMemoryHigh

| Field       | Value                                                           |
| ----------- | --------------------------------------------------------------- |
| Severity    | `warning`                                                       |
| Team        | `ops`                                                           |
| Rule        | `infra/observability/alerts/saturation.yml`, group `saturation` |
| Fires after | `5m`                                                            |

```promql
max by (namespace, pod, service) (process_resident_memory_bytes{job="kubernetes-pods"})
  / on (namespace, pod) group_left()
max by (namespace, pod) (
  label_replace(
    sum by (exported_namespace, pod) (kube_pod_container_resource_limits{resource="memory"}),
    "namespace", "$1", "exported_namespace", "(.+)"
  )
)
> 0.9
```

## Meaning

A pod's resident memory has been above 90% of its container memory limit for 5
minutes (RSS from the pod's `/metrics` divided by `kube_pod_container_resource_limits`).
Kubernetes only; compose stacks and pods without a limit do not evaluate it.

## Impact

The pod is close to an OOM kill. An OOM kill drops in-flight requests and
restarts the container.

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
q 'process_resident_memory_bytes{job="kubernetes-pods"}'
q 'nodejs_heap_size_used_bytes{job="kubernetes-pods"}'
kubectl -n "$NS" top pods -l app.kubernetes.io/name=<service>
kubectl -n "$NS" get pods -l app.kubernetes.io/name=<service> \
  -o jsonpath='{range .items[*]}{.metadata.name}{" restarts="}{.status.containerStatuses[0].restartCount}{" last="}{.status.containerStatuses[0].lastState.terminated.reason}{"\n"}{end}'
```

Heap growing steadily over hours means a leak; a jump during one operation means a
large in-memory result (an unpaginated export or import).

## Mitigation

- Stop-gap: restart the pod (`kubectl -n "$NS" delete pod <pod>`); the PodDisruptionBudget
  keeps the others serving.
- Leak introduced by a release: roll back. Roll back the release that introduced the regression with the **Rollback**
  workflow (`.github/workflows/rollback.yml`, inputs `environment`, `services`,
  `revision` or `image_tag`, `dry_run=false`). Break-glass CLI steps are in
  [deploy-rollback.md](../deploy-rollback.md) §3. Prefer Helm over
  `kubectl rollout undo`: the release is Helm-managed, and an undo leaves Helm's
  recorded revision out of step with the cluster.
- Legitimate growth: raise `resources.limits.memory` in the environment values file
  through a reviewed deploy.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `ServiceDown`
- `ReadinessProbeFailing`
