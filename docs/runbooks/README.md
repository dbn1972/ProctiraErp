# ProctiraERP Service Runbooks

Each runbook documents how to operate a single service in production:
its dependencies, SLOs, common failure modes, rollback procedure, and
escalation path. They are linked from every alert rule's `runbook_url`
annotation in `infra/observability/alerts/*.yml`.

## Conventions

- **Owner**: name of the team (Slack handle) responsible for the service.
- **SLOs**: target availability and latency. See
  `infra/observability/alerts/` for the alert rules that enforce them.
- **Failure modes**: ordered most-likely first. Each entry includes the
  symptom you'll see in dashboards/alerts and the remediation.
- **Rollback**: the canonical way to revert to the last good build.
- **Escalation**: who to page if first-line response cannot resolve.

## Index

### Release, incidents, recovery

- [release](./release.md) — pre-deploy / deploy / verify / rollback checklists mapped to `deploy.yml` and `rollback.yml`
- [incident-response](./incident-response.md) — severities (cross-tenant exposure is always SEV1), on-call template, escalation, comms and postmortem templates
- [alerts/README.md](./alerts/README.md) — one runbook section per alert rule (added by the observability PR)
- [restore](./restore.md) — database restore for compose and Kubernetes, as the migrator, with RTO/RPO
- [database-migration-rollback](./database-migration-rollback.md) — both schema tracks, forward reverts, point-in-time restore
- [deploy-rollback](./deploy-rollback.md) — W1-OPS-09 single-wave Helm atomic deploy + workflow rollback
- [secret-rotation](./secret-rotation.md) — secrets inventory and rotation (added by the infrastructure PR)
- [fees-scholarship-netting-remediation](./fees-scholarship-netting-remediation.md) — F-D1/F-D2 detection report and owner-approved data correction

Policies and plans (backup/PITR, DR plan, capacity, connection pooling, DPDP breach
notification, go-live) are in [`docs/operations/`](../operations/README.md).
Commands in these runbooks are checked by `node tools/scripts/check-runbook-commands.mjs`.

### Services

- [api-gateway](./api-gateway.md)
- [auth](./auth.md)
- [institution](./institution.md)
- [student](./student.md)
- [staff](./staff.md)
- [assessment](./assessment.md)
- [attendance](./attendance.md)
- [examination](./examination.md)
- [scholarship](./scholarship.md)
- [health](./health.md)
- [workflow](./workflow.md)
- [notification](./notification.md)
- [audit](./audit.md)
- [custom-field](./custom-field.md)
- [survey](./survey.md)
- [report](./report.md)
- [transport](./transport.md)
- [etl](./etl.md)
- [data-warehouse](./data-warehouse.md)
- [registration](./registration.md)
- [plugin](./plugin.md)
- [theme](./theme.md)
- [billing](./billing.md)
- [policy](./policy.md)
- [tenant](./tenant.md)
- [install](./install.md)
- [developer-portal](./developer-portal.md)
- [web](./web.md)
- [registration-portal](./registration-portal.md)
- [public-website](./public-website.md)
- [admin-console](./admin-console.md)
