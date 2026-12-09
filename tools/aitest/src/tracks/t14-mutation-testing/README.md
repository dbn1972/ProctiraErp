# t14 mutation testing

StrykerJS (`@stryker-mutator/core` + `@stryker-mutator/vitest-runner` 9.x, declared by `tools/aitest`) over the files that decide access, tenant scope, money and grades. The harness reports the mutation score per target (package) and per area, ranks the surviving mutants, and checks a ratchet floor per target.

## Targets

`targets.json` lists one target per package: `id`, `area` (`auth-rbac`, `tenancy`, `fees`, `payroll`, `grading`, `privacy`), `packageDir`, Stryker `mutate` patterns (a `file:start-end` range keeps a function and skips data tables, for example the `DEFAULT_ROLES` table in `rbac.ts`, which t01 pins end to end), and `minScore`. The unit test checks that every listed file exists, so a rename fails loudly.

## Run

```bash
~/bin/server-guard.sh
# all targets (weekly suite; profile none, no containers)
pnpm --filter @proctira/aitest aitest run t14-mutation-testing --out <dir>
# one target or one area, directly (from tools/aitest, where tsx resolves)
cd tools/aitest && AITEST_OUT_DIR=<dir> AITEST_T14_TARGETS=fees,payroll \
  node --import tsx src/tracks/t14-mutation-testing/run-mutation.ts
```

Environment:

| Variable                        | Default | Meaning                                                                                             |
| ------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `AITEST_T14_TARGETS`            | `all`   | comma list of target ids or areas; an unknown name is an error                                      |
| `AITEST_STRYKER_CONCURRENCY`    | `3`     | Stryker test-runner processes                                                                       |
| `AITEST_T14_TARGET_TIMEOUT_MIN` | `150`   | hard limit per target (the process group is killed)                                                 |
| `AITEST_T14_TOTAL_BUDGET_MIN`   | `240`   | limit for the whole run; a target gets at most the time left, and a target past it is not started   |
| `AITEST_T14_INCREMENTAL`        | `1`     | reuse `<out>/<target>/stryker-incremental.json`; `0` reruns every mutant                            |
| `AITEST_T14_BASELINE`           | unset   | `1` leaves the t14 `*.mutation.test.ts` files out of the sandbox, to measure the score without them |

The runner calls `serverGuard` before each target. Stryker gets no `DATABASE_URL`/`REDIS_URL`/`PG*` variables, so every `*.live.test.ts` self-skips, as in the PR unit job.

Outputs in `<dir>`: `results.json`/`results.md` (cases `t14:<target>:run` and `t14:<target>:score` against the floor), `mutation-summary.json`/`.md` (score per target and per area, top high-tier survivors), `survivors.csv` (every survived or no-coverage mutant, ranked), and `<target>/{mutation.json,stryker.log,stryker.config.json}`.

## Sandbox

Stryker copies the package to `packages/.stryker-tmp-<target>/sandbox-*`, the same depth as a package, so relative paths in vitest aliases (`../../shared/common/src/index.ts`), in tsconfig `extends` and in tests that read repo files resolve as they do from the package. Stryker's tsconfig rewrite assumes an in-package sandbox, so it is switched off (`tsconfigFile` names a file that does not exist). The sandbox is removed after each target, also after a timeout, SIGTERM/SIGINT/SIGHUP or exit of `run-mutation.ts` (it kills Stryker's process group first). `packages/.stryker-tmp-*/` is gitignored for the case where `run-mutation.ts` itself is SIGKILLed.

## Timeouts

The total budget (240 min) is below the suite limit (`suite.json` `timeoutMinutes`, 270 min), which is below the CI job limit (`timeout-minutes: 300` in `aitest-scheduled.yml`, which also covers setup). So `run-mutation.ts` stops its last target itself, before the suite runner's SIGKILL or the job limit. A target that does not start in the budget is a failed `run` case. Every output file is rewritten after each target, so a run cut short still uploads what it measured. `harness.test.ts` checks the order of the three limits.

## Survivor ranking

`triage-survivors.ts` scores each undetected mutant: logic mutators (comparison, condition, logical, arithmetic, boolean) score higher than structural ones; a line that names the area's domain words (role/permission/token, tenant/slug, cents/refund, gross/LOP, grade/score, hold/erase) adds weight; a changed `<`/`<=` limit adds weight; no coverage adds weight; text that only feeds an error or log message scores low. Tiers: high ≥ 5 points, medium ≥ 3, low otherwise. The ranking is a reading order, not a verdict: a high-tier mutant can still be equivalent (for example a guard repeated by a second guard).

## Killer tests

Tests that kill important survivors live next to the code as `packages/**/src/*.mutation.test.ts` and run in each package's normal unit job. They assert correct behaviour only. A survivor whose correct assertion fails is a defect: it becomes a finding, its assertion is saved unchanged as `P/t14-mutation-testing/patches/<id>.patch`, and the committed test leaves it out.

## Cadence

Weekly (`suite.json`, 270-minute limit) through `.github/workflows/aitest-scheduled.yml`. A full run of all targets takes about one hour at concurrency 3 on an 8-CPU host. Raise a target's `minScore` after killer tests land; never lower it to make a run pass.
