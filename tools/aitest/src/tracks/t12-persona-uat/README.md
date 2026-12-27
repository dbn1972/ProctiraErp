# t12 AI persona UAT

Ten personas (teacher, registrar, bursar, principal, nurse, librarian, warden, parent, student, platform operator) sign in through the real sign-in form and work through tasks taken step by step from the user manual, in Chromium, on a throwaway `full` stack with Keycloak. Each step keeps the manual sentence it follows and targets the control by the name the manual gives it, so a renamed or missing control shows up as doc drift.

| File                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extract-manual.ts`     | Parses the manual (outside the repo) into `manual-index.json`: chapters, headings, screen addresses, numbered steps, results, known limitations, and the text of every section a script references. Records the manual path and sha256.                                                                                                                                                                                                                                                                                                                                |
| `persona-schema.ts`     | Script format and `validatePersona` (every `manualRef` and `manualText` must exist in the indexed manual revision).                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `personas/*.json`       | The persona scripts. `personas.ts` loads them in run order (later personas use what earlier ones created).                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `setup.ts`              | Stack prerequisites a school administrator would do: links `uat-teacher` to a staff record with a class and a section, links `uat-parent`/`uat-student` to a student (port of `uatenv-link-portal-users.sh`), registers the stack gateway's single sign-on callback on the Keycloak client, and (`releasePersonaBeds`, E4R3-N2) vacates as the warden the persona student's active assignments on beds earlier persona runs created, so warden:assign-bed can run again on a reused stack or UAT. Passwords are read from the stack's `keycloak-users.tsv` in-process. |
| `runner.ts`             | Executes a task in a page and classifies every step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `classify.ts`           | Step classes and task classes (below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `drift-report.ts`       | `doc-drift.csv`/`doc-drift.md`, `personas.md`, `fail-app.csv`, `tasks.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `persona-uat.aitest.ts` | Suite entry (node runner driving the Playwright library).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `explore.ts`            | Authoring helper: signs a UAT role user in and prints headings, buttons, links, labels, alerts and form controls of given addresses. Changes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                  |

The suite is a node script rather than a Playwright test file: Playwright's test loader treats the workspace TS package `@proctira/auth`, which the foundation imports, as CommonJS and cannot load it. tsx can.

## Classes

Step: `pass`; `fail-app` (5xx, an error message or alert, Access denied); `drift` (the control, label or result the manual names is not there; a known limitation the manual documents no longer applies); `confusing` (the step works only with knowledge the manual does not give); `blocked` (an earlier step failed, a prerequisite task did not pass, or the app still shows a limitation the manual documents).

Task: `passed`, `passed-with-drift`, `failed`, `blocked`.

In `results.json` (case ids `persona:<persona>:<task>` and `persona:<persona>:<task>:<step>`): `fail-app` steps and `failed` tasks are `fail`; `blocked` is `skip` with the reason; `pass`, `drift` and `confusing` are `pass`. Doc drift is listed in `doc-drift.csv`, not filed as defects. A failing case caused by a known app defect is listed in `pending-fixes.json` with its finding and reports `pending-fix`.

A script step may carry `alt` (the way the app works today, tried only when the manual's way fails), `confusing` (an explanation shown whenever the step passes), `limitation` (the manual's known limitation and the on-screen signal that it still applies) and a task `outcome.alt` (the result the app really shows). Each carries the observed text and the suggested manual text for the next revision. The runner always tries the manual's way first, so a later manual or app change turns a drift step back to pass.

## Run

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t12-persona-uat --out "$P/t12-persona-uat/run"
# full profile + Keycloak + web, admin-console, registration-portal; ports 34550-34599
# keep a stack and replay: --reuse-state-file <state.json> --keep-stack ; one persona: AITEST_T12_PERSONAS=bursar
pnpm --filter @proctira/aitest test -- src/tracks/t12-persona-uat   # unit tests (PR CI)
```

Scheduled weekly in `aitest-scheduled.yml` (`suite.json`): about 50 tasks in a browser plus three Next builds take about an hour. Writing new persona scripts needs an agent reading the manual, so authoring stays a script/agent activity.

After a manual revision, regenerate the index and fix the scripts the validator rejects:

```bash
pnpm --filter @proctira/aitest exec tsx src/tracks/t12-persona-uat/extract-manual.ts \
  --manual /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-user-manual-2026-11-26/manual.md --write [--list 12]
```

Then update `manual.sha256` in every `personas/*.json` and run `pnpm exec prettier --write` on the track folder (the index is written compact).

## Limits

- Payment and refund results are checked as "the dialog closed without an error and the list reloaded": the fee screens show no confirmation message.
- Some saves take 20-40 s on a loaded host; the runner waits up to 30 s for lists and 45 s for results.
- The parent `Pay (sandbox)` step expects the manual's "Online payment is not available yet…" (web runs under `next start`, where sandbox payments are refused).
- The mobile app, install wizard, developer portal and public website are not covered.
