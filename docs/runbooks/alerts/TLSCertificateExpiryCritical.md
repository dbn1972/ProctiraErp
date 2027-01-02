# TLSCertificateExpiryCritical

| Field       | Value                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| Severity    | `critical`                                                                |
| Team        | `ops`                                                                     |
| Rule        | `infra/observability/alerts/endpoint_probes.yml`, group `endpoint_probes` |
| Fires after | `10m`                                                                     |

```promql
(probe_ssl_earliest_cert_expiry{job="blackbox-ingress"} - time()) < 7 * 86400
```

## Meaning

The earliest-expiring certificate in the chain that a public host serves expires in
less than 7 days. The probe URL is the alert's `instance`. Automatic renewal
(cert-manager renews 30 days before expiry by default) has not happened, or a
manually installed certificate was not replaced.

## Impact

None yet. When the certificate expires every client fails the TLS handshake:
browsers show a certificate error, and API and mobile clients fail the request. The
ingress keeps serving the expired certificate, so the service looks up from inside
the cluster while it is down for every user. `EndpointProbeFailing` pages at that
point.

## Diagnosis

```bash
URL=<instance from the alert>
HOST=$(printf '%s' "$URL" | sed -E 's#^https?://([^/]+).*#\1#')
NS=<namespace from the alert>
ING=<ingress from the alert>
```

1. The certificate the host serves:

   ```bash
   echo | openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null \
     | openssl x509 -noout -subject -issuer -dates
   ```

2. Which Secret the Ingress uses, and what it holds:

   ```bash
   SECRET=$(kubectl -n "$NS" get ingress "$ING" -o jsonpath='{.spec.tls[0].secretName}')
   kubectl -n "$NS" get secret "$SECRET" -o jsonpath='{.data.tls\.crt}' | base64 -d \
     | openssl x509 -noout -subject -enddate
   ```

   If the Secret's `notAfter` is later than the served one, the ingress controller
   has not reloaded; check its logs (`kubectl -n ingress-nginx logs deploy/<controller>`).

3. With cert-manager (the chart sets `cert-manager.io/cluster-issuer`), the
   Certificate has the Secret's name:

   ```bash
   kubectl -n "$NS" get certificate "$SECRET" -o wide
   kubectl -n "$NS" describe certificate "$SECRET" | sed -n '/Status:/,$p'
   kubectl -n "$NS" get certificaterequest,order,challenge 2>/dev/null | grep "$SECRET"
   ```

   A pending Challenge usually means the ACME DNS-01 or HTTP-01 check fails (DNS
   credentials, a firewall in front of the ingress, or a rate limit at the CA).

## Mitigation

- cert-manager: fix the failing Challenge, then ask for a renewal with
  `cmctl renew -n "$NS" "$SECRET"` and watch the Certificate become `Ready=True`.
  Do not delete the TLS Secret: until the new certificate is issued the ingress
  would serve its default certificate and every client would fail.
- Manually managed certificate: install the renewed certificate into the same
  Secret. ingress-nginx picks up the change without a restart:

  ```bash
  kubectl -n "$NS" create secret tls "$SECRET" --cert=<fullchain.pem> --key=<key.pem> \
    --dry-run=client -o yaml | kubectl apply -f -
  ```

- Verify with step 1. The alert resolves on the next probe that sees a certificate
  valid for more than 7 days.

## Escalation

This is a **critical** alert: Alertmanager pages the on-call engineer through
PagerDuty (`alertmanager.yml.tpl`, route `severity="critical"`). Declare an incident
and follow [incident-response.md](../incident-response.md) for the severity level,
the incident commander and status updates. If it is not mitigated within 30 minutes,
escalate to the next level in the on-call rotation.

## Related

- `TLSCertificateExpiringSoon`
- `EndpointProbeFailing`
