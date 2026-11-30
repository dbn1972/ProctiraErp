# Runbook — Incident response

**Owner:** platform / SRE (process), incident commander (per incident).
**Alert runbooks:** [alerts/README.md](./alerts/README.md) (one section per alert rule in
`infra/observability/alerts/`). **Related:** [release](./release.md), [restore](./restore.md),
[disaster recovery plan](../operations/disaster-recovery-plan.md),
[DPDP breach notification](../operations/dpdp-breach-notification.md).

## 1. Severity levels

| Severity | Definition                                                                        | Examples                                                                                                                                | Response                                                                      | Updates      |
| -------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------ |
| **SEV1** | Data exposure, data loss, or the platform unusable for many schools               | **any cross-tenant data exposure (always SEV1)**; suspected personal data breach; database loss; login down for all tenants; ransomware | page immediately, 24×7; incident commander within 15 min                      | every 30 min |
| **SEV2** | A core journey broken or badly degraded for one or more schools, no data exposure | attendance marking failing; fee payments failing; report cards not generating; `ErrorBudgetBurnFast` on a journey                       | page in business hours (07:00–22:00 IST), on-call otherwise; IC within 30 min | every hour   |
| **SEV3** | Partial degradation with a workaround                                             | one report slow; a worker queue backing up (`RabbitMQQueueDepthHigh`); one tenant's import failing                                      | ticket + on-call acknowledgement within 4 h                                   | daily        |
| **SEV4** | Cosmetic or single-user issue                                                     | wrong label; minor UI bug                                                                                                               | normal backlog                                                                | —            |

When unsure, pick the higher severity; downgrade later. Anything touching personal data
starts the DPDP clocks at awareness ([breach procedure](../operations/dpdp-breach-notification.md)).

## 2. Roles

| Role                    | Does                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------- |
| Incident commander (IC) | owns the incident, decides, keeps the timeline; does not debug                     |
| Operations lead         | investigates and mitigates (rollback, scale, restore)                              |
| Comms lead              | status page, school admins, parents (via schools), regulator drafts                |
| DPO                     | SEV1 with personal data: classification, Board / CERT-In filings, guardian notices |
| Scribe                  | timeline in the incident doc (UTC and IST)                                         |

## 3. On-call rotation (template — names are owner input)

| Week (Mon 09:00 IST →) | Primary              | Secondary              | Escalation manager     |
| ---------------------- | -------------------- | ---------------------- | ---------------------- |
| W1                     | `<ONCALL_PRIMARY_1>` | `<ONCALL_SECONDARY_1>` | `<ESCALATION_MANAGER>` |
| W2                     | `<ONCALL_PRIMARY_2>` | `<ONCALL_SECONDARY_2>` | `<ESCALATION_MANAGER>` |

Paging: Alertmanager routes `severity: critical` to PagerDuty and `warning` to Slack
(receivers configured by `infra/observability/render-alertmanager.sh`; keys are owner
input). Handover each Monday: open incidents, silences, risky changes this week.

## 4. Escalation matrix

| Time without mitigation | SEV1                                                             | SEV2                 |
| ----------------------- | ---------------------------------------------------------------- | -------------------- |
| 0 min                   | primary on-call                                                  | primary on-call      |
| 15 min                  | + secondary, IC named                                            | —                    |
| 30 min                  | + escalation manager, DPO if data involved                       | + secondary          |
| 60 min                  | + engineering head `<ENGINEERING_HEAD>`, owner `<OWNER_CONTACT>` | + escalation manager |
| 4 h                     | executive update, consider status page "major outage"            | engineering head     |

Vendor escalation: cloud provider support `<CLOUD_SUPPORT_PLAN>`, payment provider
`<PSP_SUPPORT>`, SMS/email providers `<MESSAGING_SUPPORT>` (owner input).

## 5. First 15 minutes

1. Acknowledge the page; open the incident channel `#inc-<yyyymmdd>-<slug>` and the doc.
2. Name the IC; set the severity.
3. Check the last change: Deploy runs in the last 2 h (`gh run list --workflow deploy.yml --limit 5`).
   If a release is suspect → roll back first ([release §4](./release.md#4-rollback)).
4. Follow the alert's runbook section ([alerts/README.md](./alerts/README.md)).
5. Cross-tenant or personal data involved → SEV1, page the DPO, preserve evidence before
   changing anything (breach procedure §4).
6. First status update.

## 6. Communication templates

**Status page — investigating**

```text
[Investigating] <Journey> is <unavailable | slow | showing errors> for <some | all> schools
since <HH:MM IST>. We are investigating and will update by <HH:MM IST>.
```

**Status page — resolved**

```text
[Resolved] <Journey> has worked normally since <HH:MM IST>. Cause: <one sentence>.
<No data was lost | Data entered between HH:MM and HH:MM needs to be re-entered>.
We will publish a summary within 5 working days.
```

**School administrators (email / admin console banner)**

```text
Subject: [ProctiraERP] <Service> incident on <date> — <status>
Dear <School> administrator,
Between <start> and <end IST>, <what users saw>. <Impact on your school's data, or "No data
was affected">. What you need to do: <nothing | re-mark attendance for period X | ...>.
Contact: <support email / phone>.
```

**Parents and students (sent through the school, in the school's languages)**

```text
<School> notice: the parent/student portal was unavailable on <date> between <times>.
<Payments made in that window are safe and will show by <time> | please retry>. You do not
need to do anything else. Questions: <school office contact>.
```

**Regulator (personal data breach)** — use the Board and CERT-In templates in the
[DPDP breach procedure](../operations/dpdp-breach-notification.md#6-templates). Never send
without the DPO and the legal approver.

Owner inputs: status page URL `<STATUS_PAGE_URL>`, support contact `<SUPPORT_CONTACT>`,
Slack/WhatsApp channels `<COMMS_CHANNELS>`.

## 7. Closing

- Mitigated → monitor for 1 h (SEV1) / 30 min (SEV2) before "resolved".
- Remove temporary measures (silences, manual scaling) or ticket them.
- Postmortem: SEV1 and SEV2 always, within 5 working days.

## 8. Postmortem template (blameless)

```markdown
# Postmortem — <title> (<SEV>, <date>)

## Summary

<2–3 sentences: what broke, who was affected, for how long>

## Impact

- Schools / users affected: <n>
- Duration: <start → end IST>, time to detect <m>, time to mitigate <m>
- Data: <none | lost window | exposed: categories, tenants>; DPDP filings: <yes/no, refs>
- SLO budget consumed: <%>

## Timeline (UTC / IST)

| Time | Event |
| ---- | ----- |

## Root cause

<the mechanism, with links to code / commits / runs>

## What went well / what went badly / where we got lucky

## Action items

| Action | Owner | Due | Ticket |
| ------ | ----- | --- | ------ |
```
