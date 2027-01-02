# Alert runbooks

One runbook per Prometheus alert in `infra/observability/alerts/*.yml`. Every alert's
`runbook_url` annotation points at its file here
(`https://github.com/dbn1972/ProctiraErp/blob/main/docs/runbooks/alerts/<AlertName>.md`).
`node --test tools/scripts/observability-alert-rules.test.mjs` fails when an alert has
no runbook, a different URL, or a severity outside `critical | warning | info`, and
when a runbook lacks one of the sections Meaning, Impact, Diagnosis, Mitigation,
Escalation and Related.

Routing (`infra/observability/alertmanager.yml.tpl`): `critical` pages through
PagerDuty, `warning` goes to Slack `#proctira-alerts`, `team=security` also goes to
`#proctira-security-alerts`. Without the receiver keys (owner inputs) each route falls
back to email. Incident handling: [incident-response.md](../incident-response.md).
SLO definitions: [SLI_SLO_CATALOG.md](../../observability/SLI_SLO_CATALOG.md).

## Critical

| Alert                                                               | Team        | Rule file             | Summary                                                          |
| ------------------------------------------------------------------- | ----------- | --------------------- | ---------------------------------------------------------------- |
| [AttendanceJourneyBurnRateFast](AttendanceJourneyBurnRateFast.md)   | engineering | `journeys.yml`        | Attendance write journey burning its 99.5% error budget at 14.4x |
| [DeploymentUnavailable](DeploymentUnavailable.md)                   | ops         | `availability.yml`    | {deployment} has no available replicas                           |
| [DrCronJobFailed](DrCronJobFailed.md)                               | ops         | `availability.yml`    | DR CronJob {job_name} failed                                     |
| [EndpointProbeFailing](EndpointProbeFailing.md)                     | ops         | `endpoint_probes.yml` | {instance} fails its external probe                              |
| [ErrorBudgetBurnFast](ErrorBudgetBurnFast.md)                       | engineering | `error_rate.yml`      | {service} burning error budget at 14.4x                          |
| [FeesPaymentJourneyBurnRateFast](FeesPaymentJourneyBurnRateFast.md) | engineering | `journeys.yml`        | Fees payment journey burning its 99.9% error budget at 14.4x     |
| [GatewayScrapeAbsent](GatewayScrapeAbsent.md)                       | ops         | `availability.yml`    | api-gateway has no healthy scrape target                         |
| [LoginJourneyBurnRateFast](LoginJourneyBurnRateFast.md)             | engineering | `journeys.yml`        | Login journey burning its 99.9% error budget at 14.4x            |
| [QueueLagCritical](QueueLagCritical.md)                             | ops         | `queue_lag.yml`       | {service} queue {topic} has more than 5000 waiting messages      |
| [ReportCardsJourneyBurnRateFast](ReportCardsJourneyBurnRateFast.md) | engineering | `journeys.yml`        | Report card read journey burning its 99.5% error budget at 14.4x |
| [ServiceDown](ServiceDown.md)                                       | ops         | `availability.yml`    | {service} is down                                                |
| [ServiceErrorRateCritical](ServiceErrorRateCritical.md)             | engineering | `availability.yml`    | {service} 5xx rate above 5% over 5m                              |
| [ServiceP99LatencyHigh](ServiceP99LatencyHigh.md)                   | engineering | `latency.yml`         | {service} P99 latency above 2s                                   |
| [TLSCertificateExpiryCritical](TLSCertificateExpiryCritical.md)     | ops         | `endpoint_probes.yml` | TLS certificate for {instance} expires in less than 7 days       |

## Warning

| Alert                                                                       | Team        | Rule file               | Summary                                                       |
| --------------------------------------------------------------------------- | ----------- | ----------------------- | ------------------------------------------------------------- |
| [AttendanceJourneyBurnRateSlow](AttendanceJourneyBurnRateSlow.md)           | engineering | `journeys.yml`          | Attendance write journey burning its 99.5% error budget at 6x |
| [AttendanceJourneyLatencyHigh](AttendanceJourneyLatencyHigh.md)             | engineering | `journeys.yml`          | Attendance write journey p95 latency above 1s                 |
| [AuthAuditWriteFailing](AuthAuditWriteFailing.md)                           | security    | `critical_journeys.yml` | Auth audit events are failing to reach the audit table        |
| [AuthLoginJourneyErrorBudgetBurn](AuthLoginJourneyErrorBudgetBurn.md)       | engineering | `critical_journeys.yml` | Auth / login journey error rate above 1%                      |
| [EndpointProbesAbsent](EndpointProbesAbsent.md)                             | ops         | `endpoint_probes.yml`   | No endpoint probe results                                     |
| [ErrorBudgetBurnSlow](ErrorBudgetBurnSlow.md)                               | engineering | `error_rate.yml`        | {service} burning error budget at 6x                          |
| [EventLoopLagHigh](EventLoopLagHigh.md)                                     | engineering | `saturation.yml`        | {service} event loop lag > 100ms                              |
| [FeesPaymentJourneyBurnRateSlow](FeesPaymentJourneyBurnRateSlow.md)         | engineering | `journeys.yml`          | Fees payment journey burning its 99.9% error budget at 6x     |
| [FeesPaymentJourneyLatencyHigh](FeesPaymentJourneyLatencyHigh.md)           | engineering | `journeys.yml`          | Fees payment journey p95 latency above 2s                     |
| [LoginJourneyBurnRateSlow](LoginJourneyBurnRateSlow.md)                     | engineering | `journeys.yml`          | Login journey burning its 99.9% error budget at 6x            |
| [LoginJourneyLatencyHigh](LoginJourneyLatencyHigh.md)                       | engineering | `journeys.yml`          | Login journey p95 latency above 1s                            |
| [ParentPortalJourneyErrorBudgetBurn](ParentPortalJourneyErrorBudgetBurn.md) | engineering | `critical_journeys.yml` | Parent portal journey error rate above 2%                     |
| [ProcessCPUHigh](ProcessCPUHigh.md)                                         | ops         | `saturation.yml`        | {service} CPU above 85% for 5m                                |
| [ProcessMemoryHigh](ProcessMemoryHigh.md)                                   | ops         | `saturation.yml`        | {service} memory usage above 90%                              |
| [QueueDeadLetterDeliveries](QueueDeadLetterDeliveries.md)                   | engineering | `queue_lag.yml`         | {service} is dead-lettering {type} messages                   |
| [QueueLagHigh](QueueLagHigh.md)                                             | ops         | `queue_lag.yml`         | {service} queue {topic} has more than 1000 waiting messages   |
| [QueueMetricsAbsent](QueueMetricsAbsent.md)                                 | ops         | `queue_lag.yml`         | api-gateway exports no queue lag metrics                      |
| [ReadinessProbeFailing](ReadinessProbeFailing.md)                           | ops         | `availability.yml`      | {deployment} has unready replicas                             |
| [ReportCardsJourneyBurnRateSlow](ReportCardsJourneyBurnRateSlow.md)         | engineering | `journeys.yml`          | Report card read journey burning its 99.5% error budget at 6x |
| [ReportCardsJourneyLatencyHigh](ReportCardsJourneyLatencyHigh.md)           | engineering | `journeys.yml`          | Report card read journey p95 latency above 3s                 |
| [ServiceErrorRateHigh](ServiceErrorRateHigh.md)                             | engineering | `availability.yml`      | {service} 5xx rate above 1% over 5m                           |
| [ServiceP95LatencyHigh](ServiceP95LatencyHigh.md)                           | engineering | `latency.yml`           | {service} P95 latency above 500ms                             |
| [TLSCertificateExpiringSoon](TLSCertificateExpiringSoon.md)                 | ops         | `endpoint_probes.yml`   | TLS certificate for {instance} expires in less than 21 days   |

## Operator database access

Several runbooks query `pg_stat_activity` with `psql "$OPERATOR_DATABASE_URL"`. That
variable is the on-call engineer's own connection string for an **operator read-only
role**. The migrations do not create it and no service uses it; ops provisions it once
per environment and keeps the password in the secret manager (owner item PRT-T07-O6).
The role needs `pg_monitor` (to see every session in `pg_stat_activity`) and
nothing else: no table privileges, no `BYPASSRLS`. On RDS,
run as the master user:

```sql
CREATE ROLE proctira_operator_ro LOGIN PASSWORD '<from the secret manager>'
  CONNECTION LIMIT 5 IN ROLE pg_monitor;
ALTER ROLE proctira_operator_ro SET default_transaction_read_only = on;
ALTER ROLE proctira_operator_ro SET statement_timeout = '30s';
```

`pg_stat_activity.query` can contain literal values from application queries (names,
admission numbers). Read it on screen; do not paste it into tickets or chat. Where the
role does not exist yet, the readiness check (`/health/ready`, `"database":"up|down"`)
and the provider console (RDS Performance Insights, connection count) answer the same
first question: is the database reachable and saturated.

## Adding an alert

1. Add the rule with `labels.severity`, `annotations.summary`, `annotations.description`
   and `annotations.runbook_url` set to this directory's URL for the alert name.
2. Add a firing and a non-firing case to `infra/observability/alerts/tests/<file>.test.yml`.
3. Write `docs/runbooks/alerts/<AlertName>.md` with the six sections and add it to the
   table above.
4. Run `promtool check rules`, `promtool test rules` and
   `node --test tools/scripts/observability-alert-rules.test.mjs`.
