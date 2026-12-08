# Personal data breach notification procedure (DPDP Act 2023 / DPDP Rules 2025)

> **Not legal advice. The legal owner must approve this procedure before go-live**
> (owner input: `LEGAL_APPROVER` below). It operationalises the engineering and
> operations side; the legal owner decides classification, wording and filings.

**Owner:** Data Protection Officer (DPO) with the incident commander.
**Related:** [incident response](../runbooks/incident-response.md) (a personal data
breach is always SEV1 there), [DATA_RETENTION.md](../DATA_RETENTION.md),
[disaster recovery plan](./disaster-recovery-plan.md).

## 1. Legal basis (as notified)

Summary of the notified text, paraphrased (sources at the end; re-read the Gazette
text before each review of this document):

- **What counts:** Section 2(u) of the Act defines a personal data breach broadly:
  unauthorised processing, or accidental disclosure, acquisition, sharing, use,
  alteration, destruction **or loss of access** to personal data that compromises
  its confidentiality, integrity or availability. There is no harm threshold, so
  ransomware that only encrypts data, or an outage that makes personal data
  unreachable, is a breach.
- **Rule 7(1), Data Principals:** on becoming aware, inform **each affected Data
  Principal without delay**, concisely and plainly, through their user account or a
  contact channel they registered: what happened (nature, extent, timing), the likely
  consequences for them, what we have done and are doing to mitigate, what they can do
  to protect themselves, and a contact person who can answer their questions.
- **Rule 7(2)(a), Board, initial:** without delay, tell the Data Protection Board what
  is known: nature, extent, timing and location of the breach and its likely impact.
- **Rule 7(2)(b), Board, detailed report:** **within 72 hours of becoming aware** (or a
  longer period the Board allows on a written request): updated facts, the events and
  reasons that led to it, mitigation done or proposed, findings about who caused it,
  remedial steps against recurrence, and a report of the notices sent to Data Principals.
- **The clock starts at awareness**, not when the investigation is complete. File early
  and thin, then supplement.
- **CERT-In (parallel, separate law):** the CERT-In Directions of 28 April 2022 require
  reporting listed cyber incidents to CERT-In within **6 hours** of noticing them. Both
  clocks run at the same time.
- **Commencement:** the Data Fiduciary duties of the Rules phase in on the dates the
  notification sets (reported as 13 May 2027 for these duties); the legal owner confirms
  the date that applies. This procedure is used from go-live regardless, because school
  contracts and CERT-In apply now.

## 2. Children's data

ProctiraERP's Data Principals are mostly children. For a child, the Act's notices go to
the **parent or lawful guardian**. The guardian's contact comes from the guardian
household records (`guardian_households`, `guardian_household_members`,
`guardian_student_custody`; respect `guardian_custody_restrictions`, which may bar
contacting a specific guardian). Staff and adult learners are notified directly.
The tenant (school) is told first so the school's own DPO and principal can co-sign the
guardian notice; the platform still owns the Rule 7(1) duty where it is the Data
Fiduciary, and the legal owner decides per contract whether the school or the platform
is the Fiduciary.

## 3. Timeline

| T+        | Action                                                                                                                                                              | Owner                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| T+0       | **Awareness**: a credible alert or report that personal data may be affected. Open a SEV1 incident; record the awareness timestamp (UTC and IST).                   | whoever sees it → on-call |
| T+0 – 1 h | Contain (revoke credentials, isolate, block egress). Preserve evidence (§4). DPO and legal owner paged. Classify: breach / not a breach, with reasons written down. | incident commander, DPO   |
| ≤ T+6 h   | **CERT-In report** if the incident is a reportable type.                                                                                                            | security lead             |
| ASAP      | **Board initial intimation** (Rule 7(2)(a)) with what is known.                                                                                                     | DPO                       |
| ASAP      | **Affected schools** told (tenant admins); **Data Principals / guardians** notified (Rule 7(1)) as soon as they can be identified.                                  | DPO, comms lead           |
| ≤ T+72 h  | **Board detailed report** (Rule 7(2)(b)), or a written extension request with reasons before the 72 h mark.                                                         | DPO, legal owner          |
| T+72 h →  | Supplement the Board report when facts change; keep the incident open; postmortem within 5 working days.                                                            | DPO, incident commander   |

## 4. Evidence to preserve (before remediation destroys it)

- Gateway and worker logs for the window (structured JSON; PII-redacted at source);
  export from the log store, with hashes.
- Database audit trail: `audit_log_entries` and the audit hash chain
  (`audit_chain_*` functions) for the tenant(s); export with
  `pg_dump --table=audit_log_entries` as the backup role into the evidence bucket.
- Auth events (`audit_log_entries` rows with `entity_type = 'auth'`), Keycloak admin/events, IP and user agents.
- A database snapshot or logical dump from **before** remediation
  (`bash tools/scripts/pg-backup.sh` with the backup role), kept under legal hold
  (`privacy_legal_holds` blocks deletion of the subjects concerned).
- Kubernetes events, Helm history (`helm history <release>`), image digests running
  (`kubectl get pods -o jsonpath='{..image}'`), GitHub Actions run logs for any deploy
  in the window.
- Object storage access logs for affected buckets.
- Chain of custody: who exported what, when, the sha256 of each file.

Logs and personal data are retained for at least one year (Rule 6(1)(e) / Rule 8(3));
CERT-In requires 180 days of ICT logs held in India. Check the log store retention
before relying on it.

## 5. Identify affected Data Principals

1. Scope by tenant first (RLS boundary): which tenants' data was reachable.
2. Per tenant, list subject ids from the audit trail or the affected tables (bind
   `app.tenant_id`, run as the backup or migrator role on a restored copy, never on the
   live primary under incident).
3. Join to contact channels: student → guardian household → member contact; staff →
   staff contact. Produce a CSV per tenant (id, channel, language) in the evidence bucket,
   encrypted.
4. Record counts and categories of personal data for the Board report.

## 6. Templates

### 6.1 Notice to an affected person or guardian (Rule 7(1))

```text
Subject: Important notice about your [child's] personal data at <SCHOOL NAME>

Dear <NAME>,

On <DATE> we became aware of an incident affecting personal data that <SCHOOL NAME>
holds in ProctiraERP.

1. What happened: <nature of the breach>, affecting <categories, e.g. name, class,
   guardian phone number>, which occurred <when / period>.
2. What this may mean for you: <likely consequences, e.g. unsolicited calls or
   messages that look like they come from the school>.
3. What we have done: <e.g. revoked the exposed credentials, closed the access path,
   engaged a forensic investigator, added access controls>.
4. What you can do: <e.g. change your parent-portal password; do not share OTPs; be
   careful with messages asking for fees or personal details; contact the school
   office to verify any request>.
5. Questions: <DPO NAME>, <TITLE>, <EMAIL>, <PHONE> (Monday–Saturday, <HOURS>).

We regret the concern this causes.
<SCHOOL NAME> and ProctiraERP
```

Deliver through the parent/student portal notification and the registered email/SMS
channel; keep delivery receipts for the Board report. Offer the tenant's languages.

### 6.2 Board initial intimation (Rule 7(2)(a))

```text
To: Data Protection Board of India
From: <DATA FIDUCIARY LEGAL NAME>, <REGISTRATION / IDENTIFICATION>
Date: <DATE>
Subject: Intimation of personal data breach under Rule 7(2)(a)

1. Description / nature: <unauthorised access | accidental disclosure | ransomware | loss of access>
2. Extent: <number and categories of Data Principals (children / guardians / staff)>,
   <categories of personal data>
3. Timing: <date and time of occurrence or estimated period>; became aware <timestamp>
4. Location: <systems, databases, regions affected>
5. Likely impact: <confidentiality / integrity / availability; potential harm>

A detailed report under Rule 7(2)(b) will follow within 72 hours of becoming aware
[or: we request an extension of <N> days because <reasons>].

<DPO NAME / AUTHORISED SIGNATORY>, <CONTACT>
```

### 6.3 Board detailed report (Rule 7(2)(b)) — section headings

1. Updated description of the breach (nature, extent, timing, location, impact).
2. Events, circumstances and reasons that led to it (timeline from the incident record).
3. Mitigation implemented or proposed.
4. Findings about the person(s) who caused it, if known.
5. Remedial measures to prevent recurrence (link the postmortem actions).
6. Report of the intimations given to affected Data Principals: counts by channel,
   times sent, delivery evidence, failures and follow-up.

### 6.4 School (tenant administrator) notice

Use the incident-response comms template "Tenant administrators" with the facts above,
the guardian notice text attached, and the platform contact.

## 7. Owner inputs

| Placeholder                   | Value (owner)                                        |
| ----------------------------- | ---------------------------------------------------- |
| `LEGAL_APPROVER`              | <name, role; approves this document and each filing> |
| `DPO_CONTACT`                 | <name, email, phone>                                 |
| `GRIEVANCE_OFFICER_CONTACT`   | <name, email, phone>                                 |
| `DPB_SUBMISSION_ACCOUNT`      | <Board portal account / method>                      |
| `CERT_IN_REPORTING_CONTACT`   | <incident@cert-in.org.in account / point of contact> |
| `FIDUCIARY_ROLE_PER_CONTRACT` | <platform or school as Data Fiduciary, per contract> |

## 8. Sources

- PIB note on the notified DPDP Rules, 2025 (14 November 2025):
  <https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf>
- Taxmann, "Personal Data Breach under the DPDP Act – Rule 7 Intimation":
  <https://www.taxmann.com/post/blog/personal-data-breach-intimation-rule-7-dpdp>
- CERT-In Directions under section 70B(6) of the IT Act, 28 April 2022 (6-hour reporting).

Content from these sources was paraphrased for compliance with licensing restrictions.
