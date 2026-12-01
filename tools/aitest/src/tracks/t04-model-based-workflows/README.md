# t04 model-based workflow tests

State machines for the school workflows, walked through the gateway API on a
throwaway core stack. Each machine lists its states, its transitions, the
states each transition may fire from, the role allowed to fire it and the API
call that fires it. Everything not listed as allowed is forbidden and must be
refused with the entity unchanged.

## Run

```bash
~/bin/server-guard.sh
A="pnpm --filter @proctira/aitest aitest"
$A run t04-model-based-workflows --out $P/t04-model-based-workflows/run   # stack up -> suite -> stack down
pnpm --filter @proctira/aitest test -- src/tracks/t04-model-based-workflows  # unit tests (PR CI)
```

On a kept stack (`$A stack up --unit t04-model-based-workflows --profile core`)
rerun the suite from `tools/aitest` with
`AITEST_STACK_STATE=<state.json> AITEST_OUT_DIR=<dir> npx vitest run --config vitest.aitest.config.ts src/tracks/t04-model-based-workflows`.
Every case creates its own applications, students, exams, items, beds and
requests, so reruns on one stack do not interfere.

| Variable                  | Default | Effect                                                                  |
| ------------------------- | ------- | ----------------------------------------------------------------------- |
| `AITEST_NUM_RUNS`         | 50      | fast-check runs per machine                                             |
| `AITEST_T04_MAX_COMMANDS` | 8       | longest random transition sequence per run                              |
| `AITEST_T04_SEED`         | clock   | fast-check seed (each `model-runs/<machine>.json` records the one used) |
| `AITEST_T04_MACHINES`     | all     | comma list of machine ids to run                                        |

Cadence: **nightly** (`suite.json`, about 5 minutes of cases on a warm stack
plus bring-up), through `.github/workflows/aitest-scheduled.yml`. Each night's
model runs use a new seed, so they explore new sequences.

## Cases

| Case                                | Asserts                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wf:<machine>:<state>:<transition>` | A fresh entity is driven to `state` along the shortest allowed path, then `transition` fires. Allowed: 2xx, the new state reads back through a GET, and the transition's observed effect changed. Forbidden: 400/409/422/423 (404 where there is nothing to act on), state and effect unchanged, and the tenant digest (`snapshotTenant`) of the machine's tables unchanged. Replay (`noopFrom`): 2xx or refusal, state unchanged. |
| `wf:<machine>:role:<transition>`    | The transition fired by a role that may not fire it (student, teacher): 403, nothing changed.                                                                                                                                                                                                                                                                                                                                      |
| `wf-seq:<machine>:<name>`           | A fixed path, for defects that only show after a sequence (shrunk model-run counterexamples are added here).                                                                                                                                                                                                                                                                                                                       |
| `wf-run:<machine>`                  | `fc.asyncModelRun` with one command per transition, allowed and forbidden from the model's state; a failure is shrunk to the shortest failing path and written to `model-runs/<machine>.json`. Pairs and sequences pending a fix are skipped so the run looks for new defects.                                                                                                                                                     |

Batch operations (year rollover) skip a forbidden member instead of refusing
it, so for them "forbidden" means 2xx with nothing changed.

## Machines

| Family              | Machine                                                         | States                                                                                                         | Rule source                                                                                                                                      |
| ------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Admissions          | `admission-application`                                         | pending, under_review, waitlisted, approved, rejected; offer drafting                                          | `APPLICATION_STATUS_TRANSITIONS` (registration-service.ts:72), manual Admissions                                                                 |
|                     | `admission-offer`                                               | draft → sent → accepted / declined                                                                             | pipeline-service.ts send/accept/decline (PRC-M327)                                                                                               |
|                     | `enrolment` (created by enquiry → application → offer → accept) | ENROLLED → WITHDRAWN / GRADUATED / TRANSFERRED                                                                 | enrollment-service.ts                                                                                                                            |
|                     | `transfer-certificate`                                          | enrolled, left, tc-issued, tc-revoked                                                                          | lifecycle-certificate-service.ts; domain rule (TC on leaving, one valid TC)                                                                      |
|                     | `promotion`, `promotion-no-section`                             | enrolled, withdrawn, promoted (one student, two new years)                                                     | calendar-service.ts rollover                                                                                                                     |
| Leave and approvals | `staff-leave`                                                   | pending → approved / rejected → cancelled; approver's queue                                                    | leave-service.ts (PRC-M373), manual Staff leave                                                                                                  |
|                     | `student-leave`                                                 | requested → approved / rejected                                                                                | attendance ops-service.ts                                                                                                                        |
|                     | `case`                                                          | open, in_progress, pending_review, resolved, closed, escalated; edits                                          | case-service.ts `VALID_STATUS_TRANSITIONS`                                                                                                       |
|                     | `approval-instance`                                             | draft → review (two principals) → approved / rejected; send back                                               | workflow-service.ts transition (PRC-M490)                                                                                                        |
|                     | `scholarship-application`                                       | draft → submitted → approved / rejected                                                                        | scholarship-service.ts                                                                                                                           |
| Exams               | `examination`                                                   | DRAFT → SCHEDULED → IN_PROGRESS → COMPLETED / PUBLISHED, CANCELLED; register, marks, admit cards, certificates | `EXAMINATION_STATUS_TRANSITIONS` (examination-service.ts:52), result-publication-service.ts, document-generation-service.ts, manual Examinations |
|                     | `grade-entry`                                                   | DRAFT → SUBMITTED → APPROVED → LOCKED → PUBLISHED, REJECTED, reopen                                            | grade-workflow.ts `TRANSITIONS`                                                                                                                  |
| Library             | `library-loan`                                                  | on_loan ⇄ returned, renew                                                                                      | library-service.ts, manual Library                                                                                                               |
|                     | `library-hold`                                                  | queued, ready, fulfilled/cancelled × copy free/out                                                             | library-service.ts holds                                                                                                                         |
| Hostel              | `hostel-bed`                                                    | free → occupied (vacate has no API)                                                                            | hostel-service.ts createAssignment                                                                                                               |
|                     | `gate-pass`                                                     | pending → approved / rejected → out → in                                                                       | `GATE_PASS_TRANSITIONS` (hostel-ops.ts:5)                                                                                                        |
|                     | `hostel-leave`, `hostel-visitor`                                | pending → approved / rejected; expected → checked_in / denied → checked_out                                    | hostel-service.ts                                                                                                                                |

Roles: the tenant administrator runs the admissions, enrolment and grade
moderation steps because `admissions_officer` and `registrar` have no grant on
those resources in the gateway registry (the permission matrix is t01's
subject). Domain roles are used elsewhere (`examinations_officer`, `librarian`,
`hostel_admin`, `hr_officer`, `principal`, `teacher`, `scholarship_officer`).

## Outputs (in `AITEST_OUT_DIR`)

- `results.json`, `results.md`: case counts and coverage. Coverage totals count every machine in `ALL_MACHINES`, so a filtered run or a run that drops a machine shows below 100%, and the suite fails unless every expected machine (all of them when `AITEST_T04_MACHINES` is unset) recorded its `wf-run:<machine>` case.
- `transitions.csv`: one row per fired pair: expectation, status, state read after, outcome, rule source.
- `table-vs-api.md`: API disagreements with the model, code-vs-manual notes (`SOURCE_NOTES` in `table-vs-api.ts`), refusal status codes per machine, untested transitions, and a state × transition coverage table per machine.
- `model-runs/<machine>.json`: runs, steps, seed and the shrunk counterexample.

## Adding a machine

Add a `Machine` in `machines/` (states, `initial`, `tables`, `create`, `read`,
`transitions`) and list it in `machines/index.ts`. `model.test.ts` checks that
every state is reachable, no transition names an unknown state and every
sequence uses known transitions. A failing assertion that is a product defect
goes into `pending-fixes.json` with its finding id (never change the model to
the buggy value); the patch that removes the entry is kept in the program folder.
