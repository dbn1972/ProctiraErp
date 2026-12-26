# Data retention — PHI & minor records (G-503 / W1-OPS-19)

## Policy summary

| Class                                  |     Default retention | Env override                                             |
| -------------------------------------- | --------------------: | -------------------------------------------------------- |
| Adult PHI (counselling, special-needs) |  2555 days (~7 years) | `PHI_RETENTION_DAYS`                                     |
| Minor-linked PHI                       | 3650 days (~10 years) | `MINOR_PHI_RETENTION_DAYS`                               |
| Database logical backups               |         30 days local | `BACKUP_RETENTION_DAYS` (Helm `dr.backup.retentionDays`) |
| Communication logs (D5)                |             18 months | `COMMUNICATION_RETENTION_MONTHS`                         |
| Consent records (D5)                   |  relationship + 3 yrs | `CONSENT_RETENTION_YEARS`                                |
| Webhook delivery payloads (PRC-M212)   |               90 days | `WEBHOOK_PAYLOAD_RETENTION_DAYS`                         |

`RETENTION_DRY_RUN` is **required**. There is no silent dry-run default:

| Value         | Meaning                                             |
| ------------- | --------------------------------------------------- |
| `0`           | Enforce deletion (production CronJob)               |
| `1`           | Sandbox dry-run (counts only; staging/dev CronJobs) |
| unset / other | Fail closed                                         |

## Job

```bash
DATABASE_URL=postgresql://... \
RETENTION_DRY_RUN=1 \
ARTIFACT_DIR=/opt/cursor/artifacts/phi-retention \
node tools/scripts/phi-retention-job.mjs
```

Writes `summary.json` with candidate counts (and applied deletes when
`RETENTION_DRY_RUN=0`), `tenantsScanned`, per-tenant counts and
`heldByLegalHold`.

- **One transaction (PRC-M559).** Counts and deletes for every tenant run in
  one psql session under `--single-transaction`. Any error, a role without
  the needed privileges, no visible tenant, or a deleted count that differs
  from the eligible count exits 1 and deletes nothing.
- **Audited (PRC-M435).** Each deleted row queues one `audit_ingest_queue`
  event for its tenant (`system:phi-retention`, `DELETE`, record and student
  ids only) in the same statement; the gateway drain seals it into the keyed
  audit chain.
- **Own role and legal holds (PRC-M623).** `DATABASE_URL` is the
  `proctira_phi_retention` role (`PHI_RETENTION_DATABASE_URL`), never the
  BYPASSRLS backup role. Tenants with `tenants.legal_hold` or an active
  tenant-scope hold, and students with an active subject hold in
  `privacy_legal_holds`, keep their rows; they are counted as held.

Helm: `dr.phiRetention.apply` must be an explicit bool — `true` in
`values-production.yaml` (enforce), `false` in staging/development (dry-run).
Unset mode refuses at `helm template` time.

## Communication logs (AIT-T10-008)

Decision D5 (draft, counsel to confirm) keeps communication logs 18 months. The gateway's
privacy domain runs a daily in-process sweep
(`packages/backend/privacy/src/communication-retention.ts`) that deletes rows older than
`COMMUNICATION_RETENTION_MONTHS` from `notifications`, `comms_delivery_log`,
`comms_circular_acks` and `parent_messages`, per tenant, in batches. A tenant with
`tenants.legal_hold` or an active tenant-scope hold is skipped; a parent message stays while
its thread's student is under a subject hold. `COMMUNICATION_RETENTION_SCHEDULER=0` turns it
off (as `AUDIT_RETENTION_SCHEDULER=0` does for audit retention); counts are logged as
`communication retention sweep complete`. The period is one value for the deployment, not
per tenant yet.

## Consent records (AIT-T10-009)

Decision D5 (draft, counsel to confirm) keeps consent records for the life of the
relationship + 3 years. `parent_consents` and `student_consents` are append-only, so the
delete runs only inside the SECURITY DEFINER function `privacy_purge_expired_consents`
(`db/sql/350_privacy_consent_retention_purge.sql`); a direct DELETE stays rejected. The
gateway's privacy domain calls it daily per tenant
(`packages/backend/privacy/src/consent-retention.ts`). A student's relationship has ended
when no enrolment is `ENROLLED`; the end date is the later of the last enrolment
`exited_at` and `students.deleted_at`, and a student with neither is never purged. Every
consent row of the student (all versions) is deleted once that date is more than
`CONSENT_RETENTION_YEARS` (default 3) in the past. Nothing is deleted for a tenant with
`tenants.legal_hold` or an active tenant-scope hold, for a student under a subject hold, or
for a student with a consent given by a guardian under a subject hold.
`CONSENT_RETENTION_SCHEDULER=0` turns it off; counts are logged as
`consent retention sweep complete`. The period is one value for the deployment, not per
tenant yet.

## Webhook delivery payloads (PRC-M212)

The owner decided (2026-11-21) to delete outbound webhook delivery payloads after 90 days and
keep the delivery metadata. The gateway's privacy domain runs a daily in-process sweep
(`packages/backend/privacy/src/webhook-payload-retention.ts`) that sets
`developer_portal_webhook_deliveries.payload` to `{}` on rows created more than
`WEBHOOK_PAYLOAD_RETENTION_DAYS` (default 90) ago, per tenant, in batches. The row keeps its
webhook, event, status, HTTP status, attempt count and timestamps. Retries are unaffected: a
queued attempt carries its own body. A tenant with `tenants.legal_hold` or an active
tenant-scope hold is skipped. `WEBHOOK_PAYLOAD_RETENTION_SCHEDULER=0` turns it off; counts are
logged as `webhook payload retention sweep complete`. The period is one value for the
deployment, not per tenant.

## Backup / restore

See `docs/BACKUP_RESTORE.md` and:

- `tools/scripts/pg-backup.sh`
- `tools/scripts/pg-restore.sh`
- `tools/scripts/restore-drill.sh` → evidence under `/opt/cursor/artifacts/restore-drill/`
