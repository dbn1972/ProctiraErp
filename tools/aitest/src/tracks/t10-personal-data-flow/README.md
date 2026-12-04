# t10 personal-data flow audit

Traces personal, child, health and staff data through every sink of a throwaway full stack and
checks minimisation, masking, retention, erasure and legal hold against the repository's privacy
code and India's DPDP Act 2023 (see `dpdp-checklist.md`; not legal advice).

## Run

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t10-personal-data-flow --unit t10-personal-data-flow --out <dir>
```

Suite `t10-personal-data-flow` (`suite.json`): weekly, profile `full` (Postgres, Redis, Kafka,
RabbitMQ, MinIO), gateway plus `etl-worker` and `exam-document-worker`, port block 34450-34499,
about 30 minutes. The gateway runs with `PHI_ENVELOPE_PROVIDER=local-stub` (PHI encrypted at rest
with the repository's non-AWS stub KMS, no secret value in the suite) and
`REPORT_ARTIFACT_STORE=memory` (the stack's MinIO has no KMS, so S3 server-side encryption of
report artefacts fails there). It keeps running in `.github/workflows/aitest-scheduled.yml`
(weekly leg).

Outputs in `<dir>`: `results.json`/`results.md` (cases and coverage), `findings.csv`,
`case-findings.json` (case id → finding id), `exposure-matrix.csv` (principal × canary field →
routes), `sinks.json` (per-sink hits, never the values), `field-inventory.json` (fresh
inventory from the live schema), `phi-retention/summary.json`.

## How it works

| Phase     | What it does                                                                                                                                                                                                                                                                                                                                         | Expected-result source                                                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| inventory | Tags every column of the migrated schema (`inventory/tagger.ts` + `tag-overrides.json`) joined with `tenant-data-registry.ts`, `domain-anonymizers.ts` and `phi-retention-job.mjs`; fails on drift from the committed `inventory/field-inventory.json`                                                                                               | committed inventory                                                                                                                             |
| seed      | Plants `AITCANARY-<run>-<FIELD>` values through the API (`seed.ts`): a rich enrolled student (names, national id, identity document, contacts, guardian block), its health records (allergy, condition + medication, diagnosis, counselling reason + case notes), a staff member (names, identity number, phone, email) and fresh lifecycle subjects | —                                                                                                                                               |
| api       | Walks every GET route as every catalogue role of tenant S plus the student's own guardian (`sinks/api.ts`); one case per (route, field)                                                                                                                                                                                                              | `rules.ts` (student `maskStudentPii`, health `hasHealthAccess`, `applyCounsellingCaseNotesAcl`, staff `canViewStaffIdentity`, portal ownership) |
| exports   | Every report-catalogue report and format, as admin and as every role; audit rows around each export; audit rows around walked export routes that return identifiers or health data                                                                                                                                                                   | rules table; report `emitAudit` (PRC-L340)                                                                                                      |
| database  | Read-only canary scan of every text/json/bytea column (`sinks/db.ts`), grouped as audit, outbox, analytics, search, communication, health (PHI at rest)                                                                                                                                                                                              | PRC-M629/DR47 event minimisation, PRC-L559, W1-SEC-04 PHI envelope                                                                              |
| bus       | RabbitMQ tap queue bound `#` to the topic exchanges before seeding; every Kafka topic from the beginning; MinIO `/data` (`sinks/bus.ts`)                                                                                                                                                                                                             | DR47                                                                                                                                            |
| backup    | `tools/scripts/pg-backup.sh` in refuse / plaintext-allowed / GnuPG modes (`sinks/backup.ts`); restore path re-applies erasures                                                                                                                                                                                                                       | PRC-L383, docs/BACKUP_RESTORE.md, DPDP s.12                                                                                                     |
| lifecycle | Erasure four-eyes flow and post-erasure scan, subject legal hold (erasure, delete, release), PHI retention job dry run on back-dated rows, retention coverage per class, consent withdrawal (`lifecycle.ts`)                                                                                                                                         | `privacy-service.ts`, `tenant-data-registry.ts`, docs/DATA_RETENTION.md, decision D5                                                            |
| logs      | Canary and secret patterns in the service logs (`sinks/logs.ts`, `sinks/scan.ts`)                                                                                                                                                                                                                                                                    | PRC-L344/L353                                                                                                                                   |

Regenerate the inventory after a schema change (review the new tags, add corrections to
`inventory/tag-overrides.json`):

```bash
pnpm --filter @proctira/aitest aitest stack up --unit t10-personal-data-flow --profile db
AITEST_STACK_STATE=~/.local/state/proctira-aitest/proctira-aitest-t10-personal-data-flow/state.json \
  pnpm --filter @proctira/aitest exec tsx src/tracks/t10-personal-data-flow/inventory/build-field-inventory.ts
pnpm --filter @proctira/aitest aitest stack down --unit t10-personal-data-flow
```

## Defects

A failing case is a finding (`findings.csv`, ids `AIT-T10-NNN` in a stable severity/key order).
Its case id goes into `pending-fixes.json`, so the suite reports it `pending-fix` and the leg
stays green; `P/t10-personal-data-flow/patches/<finding id>.patch` removes the entries again
once the fix has merged. Unit tests (`*.test.ts`, PR CI): tagger on schema snippets, canary
search over CSV/JSON/text, the rule table (kept in step with `staff-access.ts`), log secret scan,
and the static design checks.

A sink with nothing in it is a `skip`, not a pass: Kafka with no topic (no producer is wired)
and MinIO with no object (the artefact store is in memory). The static design checks match
code with comments removed, never documentation: the restore check needs a restore script that
reads `privacy_erasure_requests` or runs a re-apply-erasures command, the consent check needs a
SQL read of the consent tables or a call of a consent reader, and the retention check needs an
uncommented age-based `DELETE`.
