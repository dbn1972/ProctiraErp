# TLSCertificateExpiringSoon

| Field       | Value                                                                     |
| ----------- | ------------------------------------------------------------------------- |
| Severity    | `warning`                                                                 |
| Team        | `ops`                                                                     |
| Rule        | `infra/observability/alerts/endpoint_probes.yml`, group `endpoint_probes` |
| Fires after | `1h`                                                                      |

```promql
(probe_ssl_earliest_cert_expiry{job="blackbox-ingress"} - time()) < 21 * 86400
```

## Meaning

A public host's certificate chain expires in less than 21 days. cert-manager renews
30 days before expiry by default, so a certificate it manages should never get
here. Either renewal is failing or the certificate is managed by hand.

## Impact

None yet. At 7 days `TLSCertificateExpiryCritical` pages (this warning is then
inhibited for the same host). At expiry every client fails TLS.

## Diagnosis

Follow the Diagnosis steps in
[TLSCertificateExpiryCritical](TLSCertificateExpiryCritical.md): the served
certificate, the Ingress Secret and, with cert-manager, the Certificate,
CertificateRequest, Order and Challenge.

## Mitigation

Fix renewal now, while there is time: the failing Challenge for cert-manager, or the
renewal ticket for a manual certificate. The steps are in
TLSCertificateExpiryCritical, Mitigation. The alert resolves when the host serves a
certificate valid for more than 21 days.

## Escalation

This is a **warning** alert: Alertmanager posts it to Slack `#proctira-alerts`
(route `severity="warning"`). It does not page. The on-call engineer acknowledges it
in working hours. Raise it to an incident under
[incident-response.md](../incident-response.md) if users report impact or a related
critical alert fires.

## Related

- `TLSCertificateExpiryCritical`
- `EndpointProbeFailing`
