# EndpointProbeFailing

| Field       | Value                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| Severity    | `critical`                                                                |
| Team        | `ops`                                                                     |
| Rule        | `infra/observability/alerts/endpoint_probes.yml`, group `endpoint_probes` |
| Fires after | `2m`                                                                      |

```promql
probe_success{job="blackbox-ingress"} == 0
```

## Meaning

blackbox-exporter has failed to fetch a public URL for 2 minutes. The URL (the
alert's `instance`) is `https://<Ingress host><readiness path>`, for example
`https://api.<domain>/health/ready`. The probe goes through DNS, the ingress
controller and TLS like a client does, so it fails when any of them fails:

- the certificate expired, does not match the host or is not trusted;
- the ingress has no ready endpoint behind it (`DeploymentUnavailable`), or the
  service answers its readiness path with a non-2xx status;
- the ingress controller, load balancer or DNS record is broken.

A request that fails before it reaches the gateway leaves no trace in the gateway's
own metrics, so this alert can be the only one that fires.

## Impact

Clients that use this host fail. With an expired certificate, browsers show a
certificate error, and the mobile app and API clients fail the TLS handshake.

## Diagnosis

```bash
URL=<instance from the alert>
HOST=$(printf '%s' "$URL" | sed -E 's#^https?://([^/]+).*#\1#')
NS=<namespace from the alert>
# Kubernetes: port-forward your Prometheus service to 9090 first.
PROM_URL=http://127.0.0.1:9090
q() { curl -sG "$PROM_URL/api/v1/query" --data-urlencode "query=$1" | jq -c '.data.result[] | {metric, value: .value[1]}'; }
```

1. What the probe saw. `probe_http_status_code` 0 means the request did not
   complete (TLS, DNS or connect); 5xx means the ingress or the service answered
   with an error:

   ```bash
   q "probe_http_status_code{instance=\"$URL\"}"
   q "probe_ssl_earliest_cert_expiry{instance=\"$URL\"} - time()"
   ```

   No `probe_ssl_earliest_cert_expiry` result while the probe fails usually means the
   certificate did not verify.

2. The certificate the host serves now:

   ```bash
   echo | openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null \
     | openssl x509 -noout -subject -issuer -dates
   curl -sS -o /dev/null -w 'HTTP %{http_code}\n' "$URL"
   ```

   `notAfter` in the past, or curl `SSL certificate problem: certificate has expired`
   (exit 60), is an expired certificate: go to
   [TLSCertificateExpiryCritical](TLSCertificateExpiryCritical.md), Mitigation.

3. TLS is fine but the status is 503 or 502: check the Deployment behind the
   Ingress. The chart gives the Ingress, its Service and its Deployment the same name.

   ```bash
   ING=<ingress from the alert>
   kubectl -n "$NS" get ingress "$ING" -o wide
   kubectl -n "$NS" get endpoints "$ING"
   kubectl -n "$NS" get deploy "$ING"
   ```

   An empty endpoint list means no ready replica: follow
   [DeploymentUnavailable](DeploymentUnavailable.md).

4. Connect or DNS errors (`curl` exit 6 or 7): check the DNS record and the load
   balancer in front of the ingress controller, and the controller pods
   (`kubectl -n ingress-nginx get pods`).

## Mitigation

- Expired or wrong certificate: replace it (see TLSCertificateExpiryCritical). The
  probe recovers on its next run.
- No ready replica: fix the dependency or roll back (DeploymentUnavailable).
- Ingress controller or load balancer down: restore it; every host on it is affected.

The alert resolves on the first successful probe after the fix.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `TLSCertificateExpiryCritical`
- `TLSCertificateExpiringSoon`
- `DeploymentUnavailable`
- `EndpointProbesAbsent`
