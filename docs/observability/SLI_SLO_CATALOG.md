# ProctiraERP SLI and SLO catalogue: key user journeys

**Status:** rules in `infra/observability/alerts/journeys.yml`, tested by
`infra/observability/alerts/tests/journeys.test.yml` (`promtool test rules`).
Dashboard: `infra/observability/grafana/dashboards/journeys.json` (uid `proctira-journeys`).

This catalogue covers the four journeys that schools notice first when they break:
signing in, marking attendance, paying fees and reading report cards. The per-service
alerts (`availability.yml`, `error_rate.yml`, `latency.yml`) still cover everything
else at service level.

## How the SLIs are measured

All four SLIs come from the api-gateway's HTTP metrics, which
`@proctira/observability` (`packages/shared/observability/src/fastify-plugin.ts`)
records for every request:

- `http_requests_total{service, method, route, status_code}`
- `http_request_duration_seconds_bucket{service, method, route, status_code, le}`

`route` is the registered Fastify route pattern (`request.routeOptions.url`), for
example `/api/v1/fees/invoices/:id/pay`. It is never the raw URL, so record ids do not
create new series. Paths that match no route are collapsed to `__unmatched__`. There
is no `tenant_id` label by design (W1-SEC-07), so journey SLOs are platform-wide.

- **Availability SLI** = 1 − (responses with `status_code=~"5.."` ÷ all responses) on
  the journey's routes. A 4xx (wrong password, validation failure, permission denied)
  is the caller's error and does not spend the error budget.
- **Latency SLI** = p95 of `http_request_duration_seconds` on the journey's routes over
  5 minutes, from `histogram_quantile(0.95, ...)`.
- **Window**: 30 days rolling. Prometheus must keep at least 31 days of data
  (`--storage.tsdb.retention.time=31d` in
  `infra/observability/docker-compose.observability.yml`); with less, the 30-day
  budget figures and the dashboard's "Error budget remaining (30d)" panel cover only
  the retained days.

## Journeys

| Journey           | Routes (`route` label, api-gateway)                                                                                    | Availability SLO | Latency SLO (p95) | Error budget (30d)                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------- | --------------------------------------------- |
| Login             | `/api/v1/auth/{login,callback,password,password/mfa,ticket,refresh}` (all methods)                                     | 99.9%            | < 1 s             | 0.1% of requests, about 43 min of full outage |
| Attendance write  | `POST\|PUT\|PATCH\|DELETE /api/v1/attendance/**` except `/api/v1/attendance/reports/**`                                | 99.5%            | < 1 s             | 0.5%, about 3.6 h                             |
| Fees payment      | `POST /api/v1/fees/payments`, `POST /api/v1/fees/invoices/:id/pay`, `POST /api/v1/parent-portal/fees/invoices/:id/pay` | 99.9%            | < 2 s             | 0.1%, about 43 min                            |
| Report cards read | `GET /api/v1/report-cards/jobs/**`, `GET /api/v1/gradebook/report-cards[/**]`                                          | 99.5%            | < 3 s             | 0.5%, about 3.6 h                             |

Where the routes come from:

- Login: `packages/backend/auth/src/keycloak/routes.ts` registers these under the
  `/api/v1/auth` prefix (`app.ts` `registerKeycloakAuthRoutes`). The non-Keycloak dev
  `authPlugin` (`packages/backend/auth/src/routes.ts`) uses the same `login` and
  `refresh` patterns. `/me`, `/tenants`, `/roles` and `/logout` are excluded: they are
  not part of getting signed in.
- Attendance: `packages/backend/attendance/src/routes.ts` (`/student`, `/student/bulk`,
  `/staff`) and `ops-routes.ts` (`/regularisation`, `/leave-requests`, `/devices`,
  `/ingest`), mounted at `/api/v1/attendance` by `apps/api-gateway/src/domain-plugins.ts`.
  `POST /reports/export` is a read and is excluded.
- Fees payment: `packages/backend/fees/src/fees-plugin.ts` (`POST /payments`,
  `POST /invoices/:id/pay`) and `packages/backend/parent-portal/src/routes.ts`
  (`POST /fees/invoices/:id/pay` under `/api/v1/parent-portal`).
- Report cards: `packages/backend/assessment/src/report-card-routes.ts`
  (`GET /jobs/:jobId`, `GET /jobs/:jobId/download` under `/api/v1/report-cards`) and
  `packages/backend/gradebook/src/routes.ts` (`GET /report-cards`, `/report-cards/:id`,
  `/report-cards/:id/download` under `/api/v1/gradebook`). Template and comment admin
  screens are not part of reading a report card.

When a journey route is added or renamed, update the regular expressions in
`journeys.yml` (every rule in that journey's group), this table, and the test series
in `tests/journeys.test.yml`.

## Why these targets

- **Login 99.9%, p95 < 1 s.** Every other journey starts with a sign-in, and a failed
  login blocks the whole school, including staff who need to mark attendance in the
  first period. The Keycloak password grant plus token exchange is two network hops;
  1 s leaves room for both on a normal day.
- **Attendance write 99.5%, p95 < 1 s.** Attendance is marked in a short morning
  window by many teachers at once, so it must be fast. The web client keeps the
  roster on screen and a teacher can retry, so a short failure costs a retry, not lost
  data. 99.5% gives a budget that a single bad deploy does not exhaust.
- **Fees payment 99.9%, p95 < 2 s.** A failed payment is money, a parent complaint
  and a reconciliation task. The payment path writes the payment, the ledger and the
  receipt in one transaction, so 2 s is the realistic p95 rather than 1 s.
- **Report cards read 99.5%, p95 < 3 s.** Report cards are read in bursts after
  results are published. Downloads stream generated documents, so 3 s is allowed.
  The generation itself is asynchronous (report-card jobs) and is not in this SLI.

These are starting targets. Review them after 30 days of production data: if a
journey never gets near its budget, tighten it; if it pages for causes nobody can
act on, fix the cause or relax the target, and record the change here.

## Recording rules

For each journey `<j>` in `login`, `attendance`, `fees_payment`, `report_cards`:

| Rule                                                               | Meaning                                                     |
| ------------------------------------------------------------------ | ----------------------------------------------------------- |
| `journey:<j>:error_ratio:rate5m`, `:rate30m`, `:rate1h`, `:rate6h` | 5xx ÷ all requests on the journey's routes over that window |
| `journey:<j>:requests:rate1h`                                      | Requests per second on the journey's routes over 1 h        |
| `journey:<j>:latency_p95:rate5m`                                   | p95 latency in seconds over 5 m                             |

Each series carries `journey` = `login`, `attendance`, `fees-payment` or `report-cards`.
The denominators use `clamp_min(..., 1e-9)`, so a journey with no traffic records an
error ratio of 0 instead of NaN.

## Alerts

Multi-window, multi-burn-rate alerts (Google SRE Workbook, chapter 5). Budget `B` is
`1 − SLO` (0.001 for 99.9%, 0.005 for 99.5%).

| Alert                    | Condition                                                                 | for | Severity | Meaning                                                           |
| ------------------------ | ------------------------------------------------------------------------- | --- | -------- | ----------------------------------------------------------------- |
| `<J>JourneyBurnRateFast` | error ratio > 14.4·B on 5m **and** 1h, and ≥ 60 requests in the last hour | 2m  | critical | 2% of the 30-day budget spent in 1 h; budget gone in about 2 days |
| `<J>JourneyBurnRateSlow` | error ratio > 6·B on 30m **and** 6h                                       | 15m | warning  | 5% of the budget spent in 6 h; budget gone in about 5 days        |
| `<J>JourneyLatencyHigh`  | p95 over 5m above the latency SLO                                         | 15m | warning  | The journey is slow enough that users notice                      |

`<J>` is `Login`, `Attendance`, `FeesPayment` or `ReportCards`, so there are 12 alerts.
The 60-requests-per-hour floor on the fast alert stops one failed request at night
from paging; the slow alert has no floor because its 6 h window already smooths low
traffic.

Each alert has `severity`, `team`, `slo` and `journey` labels and a `runbook_url` to
`docs/runbooks/alerts/<AlertName>.md`. Alertmanager routes `critical` to PagerDuty and
`warning` to Slack (`infra/observability/alertmanager.yml.tpl`).

Related journey alerts in `critical_journeys.yml`:

- `AuthLoginJourneyErrorBudgetBurn`: > 1% 5xx on the login routes for 5m (warning).
  It predates this catalogue and gives an earlier, simpler signal than the burn alerts.
- `ParentPortalJourneyErrorBudgetBurn`: > 2% 5xx on `/api/v1/parent-portal/**` for 10m
  (warning).
- `AuthAuditWriteFailing`: `auth_audit_events_total{outcome="failed"}` increased in the
  last 15 minutes (warning, `team=security`). Sign-in events are reaching only the
  gateway log, not the audit table.

## Known limits

- The SLIs are measured at the gateway. A request that never reaches it (DNS, TLS,
  ingress or load-balancer failure) is not counted. `GatewayScrapeAbsent` and the
  external uptime probe the owner configures cover that gap.
- Login through Keycloak's own hosted pages is measured only at the gateway callback.
  Keycloak's own metrics are not scraped by this repository.
- Fees payment with a live payment provider adds the provider's latency to the
  parent-portal pay route. The provider is sandbox until the Razorpay keys are set
  (owner input), so the 2 s target has not been measured against a live provider.
