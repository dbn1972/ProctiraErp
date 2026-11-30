# ProctiraERP — Critical journey SLOs (G-502)

**Date:** 2026-09-08, updated 2026-11-29 (prod-readiness Track 3)  
**Scope:** SLO contract linking Prometheus alert rules under
`infra/observability/alerts/` to critical product journeys and runbooks.

The SLIs, SLO targets, rationale and recording rules for login, attendance, fees
payment and report cards are in [SLI_SLO_CATALOG.md](SLI_SLO_CATALOG.md). This page
maps every critical journey to its alerts.

## Journey SLOs

All journey SLIs are measured on the api-gateway's `http_requests_total` and
`http_request_duration_seconds_bucket`, scoped by the `route` label (the registered
Fastify route pattern).

| Journey                    | SLI                                                                                  | Target (30d)                      | Alert rules                                                                               | Runbooks                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------ | --------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Login                      | Non-5xx on `/api/v1/auth/{login,callback,password,password/mfa,ticket,refresh}`; p95 | 99.9%, p95 < 1 s                  | `journeys.yml` `LoginJourney*`; `critical_journeys.yml` `AuthLoginJourneyErrorBudgetBurn` | `docs/runbooks/alerts/LoginJourney*.md`, `AuthLoginJourneyErrorBudgetBurn.md` |
| Attendance write           | Non-5xx on attendance writes; p95                                                    | 99.5%, p95 < 1 s                  | `journeys.yml` `AttendanceJourney*`                                                       | `docs/runbooks/alerts/AttendanceJourney*.md`                                  |
| Fees payment               | Non-5xx on counter and parent-portal fee pay routes; p95                             | 99.9%, p95 < 2 s                  | `journeys.yml` `FeesPaymentJourney*`                                                      | `docs/runbooks/alerts/FeesPaymentJourney*.md`                                 |
| Report cards read          | Non-5xx on report card job and gradebook report card reads; p95                      | 99.5%, p95 < 3 s                  | `journeys.yml` `ReportCardsJourney*`                                                      | `docs/runbooks/alerts/ReportCardsJourney*.md`                                 |
| Parent portal              | Non-5xx on `/api/v1/parent-portal/**`                                                | 98% over 10 min (alert threshold) | `critical_journeys.yml` `ParentPortalJourneyErrorBudgetBurn`                              | `docs/runbooks/alerts/ParentPortalJourneyErrorBudgetBurn.md`                  |
| Auth audit trail           | No `auth_audit_events_total{outcome="failed"}`                                       | 0 failed writes                   | `critical_journeys.yml` `AuthAuditWriteFailing`                                           | `docs/runbooks/alerts/AuthAuditWriteFailing.md`                               |
| Master schedule publish    | Service-level non-5xx and p95 on api-gateway                                         | 99.9%, p95 < 500 ms               | `error_rate.yml`, `latency.yml`                                                           | `docs/runbooks/alerts/ErrorBudgetBurn*.md`, `ServiceP95LatencyHigh.md`        |
| Health counselling write   | Service-level non-5xx on api-gateway                                                 | 99% over 5 min (alert threshold)  | `availability.yml` `ServiceErrorRate*`                                                    | `docs/runbooks/alerts/ServiceErrorRate*.md`                                   |
| Platform deploy / rollouts | Scrape `up`, deployment available replicas                                           | every replica ready               | `availability.yml` `ServiceDown`, `GatewayScrapeAbsent`, `ReadinessProbeFailing`          | `docs/runbooks/alerts/<AlertName>.md`                                         |

## Alert → runbook wiring

Every alert's `runbook_url` annotation is
`https://github.com/dbn1972/ProctiraErp/blob/main/docs/runbooks/alerts/<AlertName>.md`.
`tools/scripts/observability-alert-rules.mjs` (run by the Observability Config
workflow) fails when an alert has no such URL, a severity outside
`critical | warning | info`, or no runbook file. The index is
[docs/runbooks/alerts/README.md](../runbooks/alerts/README.md).

## Validation

```bash
promtool check rules infra/observability/alerts/*.yml
promtool test rules infra/observability/alerts/tests/*.yml
node --test tools/scripts/observability-alert-rules.test.mjs
node tools/scripts/validate-observability.mjs
```

## Residual

- Master schedule publish and health counselling still use service-level alerts;
  they have no route-scoped SLO yet.
- PagerDuty / Statuspage remain waived (G-506) until accounts exist. The receiver keys
  are owner inputs (`infra/observability/render-alertmanager.sh` environment).
