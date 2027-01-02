# T9 student bulk import: fix evidence (PRT-T09-5, -6, -7, -8)

Lane evidence from the production-readiness test program (workflow wf_651283c316c797a3).
The T9 RUN step imported a legacy-style register of 1,000 students as `.xlsx` and as CSV
on the `prt1217-func` release. The `.xlsx` answered 500 after 49 s (Prisma's 5,000 ms
interactive-transaction timeout), CSV and `.xls` answered 400, failed batches burned
admission numbers, and duplicate detection slowed with every student in the tenant.
Full lane notes: `.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t09-multitenant-import/`.

All runs below used the func postgres (`prt1217-func-postgres-1`, capped at 0.10 CPU) as the
runtime role `proctira_app`.

| File                        | Content                                                                                                                                                                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failing-first-unit.txt`    | The new unit tests against origin/main source: 8 fail (batch duplicate lookup, admission numbers after a rollback, permanent-failure ack, CSV and `.xls` uploads)                                                                                                            |
| `failing-first-live.txt`    | `prisma-student-bulk-import.live.test.ts` against origin/main source: 3 of 3 fail (5,000 rows hit the 5 s timeout after 145 s; the name + birth-date duplicate past the first 100 same-name students is missed; a rolled-back batch moved the admission counter from 1 to 4) |
| `fixed-live.txt`            | The same suite on this branch: 3 of 3 pass (5,000 rows plus a full duplicate re-run in 67 s)                                                                                                                                                                                 |
| `import-rerun-summary.json` | The T9 import leg re-run through the route handler, `ImportService` and `PrismaStudentRepository` in-process, each file into a fresh tenant                                                                                                                                  |
| `import-rerun.mts.txt`      | The script that produced it                                                                                                                                                                                                                                                  |

Re-run result (`import-rerun-summary.json`):

| File                                               | Upload                                                                  | Reconciliation                                                                                                                                                       | Repeat upload               |
| -------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| A: legacy `.xlsx`, 1,000 rows, 40 deliberately bad | 200                                                                     | 960 imported + 40 rejected = 1,000; the 40 rejected rows are exactly the bad rows, each with the expected field; 960/960 per-row hash matches; admission counter 960 | 0 created, 960 duplicates   |
| B: legacy CSV, 1,000 rows, `text/csv`              | 200 in 3.9 s                                                            | 1,000 + 0 = 1,000; 1,000/1,000 hash matches; counter 1,000                                                                                                           | 0 created, 1,000 duplicates |
| C: BIFF `.xls`                                     | 400 `INVALID_FILE_TYPE` with "Legacy .xls workbooks are not supported…" | 0 rows                                                                                                                                                               |                             |

No row was written outside the importing tenant.

The leg then re-ran over HTTP on the func release, with a gateway image built from this branch
merged with the two other T9 fix branches (`prt1217/api-gateway:t09fix-68f30c310ac5`, decision
PRT-T09-D14), each upload as the first admin of a freshly onboarded tenant
(`import-http-summary.json`, `import-http-rerun.mjs.txt`):

| Upload                                                                                  | Result                                                                            |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A `.xlsx`, synchronous                                                                  | 200 in 11.2 s; 960 + 40 = 1,000; 960/960 hash matches                             |
| B CSV, `text/csv`                                                                       | 200 in 4.5 s; 1,000/1,000 hash matches                                            |
| B as `.xlsx` with `async=true`                                                          | 202, job `completed` after 9 s through the queue worker; 1,000/1,000 hash matches |
| C `.xls`                                                                                | 400 `INVALID_FILE_TYPE` with the legacy-`.xls` message                            | Legacy admission numbers, class and section |
| placement and guardian records are still not imported (PRT-T09-9, an owner scope item). |
