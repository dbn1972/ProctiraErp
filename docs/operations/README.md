# Operations

Policies and plans for running ProctiraERP in production. Step-by-step procedures live
in [`docs/runbooks/`](../runbooks/README.md). Every `bash tools/...`, `node tools/...`,
`pnpm ...` and workflow reference in these documents is checked against the repository
by `node tools/scripts/check-runbook-commands.mjs` (CI job `reusable-ci-assets`).

| Document                                                      | What it covers                                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [migration-deploy-procedure](./migration-deploy-procedure.md) | expand → deploy → contract, lock/statement timeouts, pre-deploy backup, forward-only rollback  |
| [backup-and-pitr-policy](./backup-and-pitr-policy.md)         | what is backed up, frequency, retention, encryption, offsite, Object Lock, managed PITR target |
| [disaster-recovery-plan](./disaster-recovery-plan.md)         | DB loss, region loss, bad migration, ransomware/credential compromise, object-store loss       |
| [capacity-and-scaling](./capacity-and-scaling.md)             | HPA ranges, measured rehearsal numbers, scaling triggers                                       |
| [connection-pooling](./connection-pooling.md)                 | `PG_POOL_*` settings, connection budget, when to add RDS Proxy / PgBouncer                     |
| [dpdp-breach-notification](./dpdp-breach-notification.md)     | DPDP Rule 7 and CERT-In timelines, evidence, templates (legal approval required)               |
| [release-rehearsal](./release-rehearsal.md)                   | how to run the release rehearsal; measured downtime, RTO, RPO and load-smoke figures           |
| [go-live-checklist](./go-live-checklist.md)                   | readiness, legacy data migration, cutover plan, rollback point, hypercare                      |

Related: [`docs/BACKUP_RESTORE.md`](../BACKUP_RESTORE.md) (RPO/RTO targets),
[`docs/DEPLOYMENT_TOPOLOGY.md`](../DEPLOYMENT_TOPOLOGY.md), [`docs/PRODUCTION_READINESS.md`](../PRODUCTION_READINESS.md).
