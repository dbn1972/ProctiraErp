# T9 cross-tenant input checks: fix evidence (PRT-T09-11, PRT-T09-12)

Lane evidence from the production-readiness test program (workflow wf_651283c316c797a3).
The T9 isolation sweep ran the t02 generators across 150 ordered tenant pairs at 50 tenants.
It found no leak and no victim state change, but:

- PRT-T09-11: `POST /api/v1/timetable/generation-jobs` stored another tenant's staff id in
  the attacker's job input (150 of 150 pairs), and its institution, academic period and bell
  schedule ids pointed at rows that exist in no tenant (250 of 250 jobs).
- PRT-T09-12: `POST /api/v1/students/:studentId/certificates` without a body answered 500,
  which the t02 oracle counts as an inconclusive skip (150 cases).

Full lane notes: `.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t09-multitenant-import/`.

| File                             | Content                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `failing-first-timetable.txt`    | `generation-input-scope.test.ts` against origin/main source: 8 of 9 fail (each foreign or unknown id is accepted and a job row is stored) |
| `fixed-timetable.txt`            | The same test on this branch: 9/9 pass                                                                                                    |
| `failing-first-certificates.txt` | `certificates/routes.test.ts` against origin/main source: the no-body case answers 500                                                    |
| `fixed-certificates.txt`         | The same test on this branch: 12/12 pass                                                                                                  |
