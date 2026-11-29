# t06 compressed academic year

Walks one whole academic year of tenant S (Sunrise) in simulated time on a
throwaway `core` stack, and checks the reports and balances at every month,
term and year end against SQL and against what the harness itself sent.
The default year `AITEST_YEAR=2027-28` contains 29 February 2028.

## Run

```bash
~/bin/server-guard.sh
A="pnpm --filter @proctira/aitest aitest"
$A run t06-compressed-year --out $P/t06-compressed-year/run     # stack up -> suite -> stack down (~6 min)
AITEST_T06_SPAN=term1 $A run t06-compressed-year --out <dir>    # April-September only
pnpm --filter @proctira/aitest test -- src/tracks/t06-compressed-year   # unit tests (PR CI)
```

`AITEST_T06_SPAN` is `probe` (setup phase only), `term1` or `year` (default).
On a kept stack (`aitest run t06-compressed-year --keep-stack`) the suite needs
a fresh stack for every run: the year it creates overlaps itself on a rerun.

Cadence: **weekly** (`suite.json`), through `.github/workflows/aitest-scheduled.yml`.

## Controllable clock

The backend has no clock abstraction, so `suite.json` loads
`clock-preload.mjs` into the gateway (`stack.serviceNodeOptions`; the runner
resolves the path against `tools/aitest`) and points `AITEST_CLOCK_FILE` at
`<projectDir>/clock.json`. The preload replaces `Date` with real time plus an
offset taken from that file (`{ "now": ISO, "seq": n }`, polled every 200 ms)
and writes `clock.json.ack` from the main thread once applied. `clock.ts`
writes the file, waits for the ack and checks `GET /health` `timestamp`.
Tokens are minted with the simulated `iat`, because the gateway's JWT clock
moves too. The harness moves the clock forward only (gateway caches such as
the tenant-zone cache use simulated expiry times).

Postgres, Redis TTLs and `performance.now()` keep real time. Every
`now()`/`CURRENT_DATE`/`CURRENT_TIMESTAMP` in `db/sql` and
`packages/backend/*/src/pg-*.ts` is listed in the run's
`sql-now-inventory.json` (coverage limit; the ones near due/status/period
words are flagged `decides`). The harness passes explicit dates wherever an
API accepts them.

## What a run does

| Phase               | Simulated time                         | Checks                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| setup               | mid-March of the seeded year           | clock follows; tenant zone from config; IST today/tomorrow at 00:20 and 23:45 IST; 29 Feb 2027 refused; the year, two terms, a quarter ending 29 Feb 2028, 30 Feb refused; calendar events (holidays, breaks, exam/grading windows, Sports day on 29 Feb)                                                                                               |
| rollover:in         | 31 March 23:00 IST                     | dry-run plan = SQL; promotion to grade order + 1; terminal grade GRADUATED on the old year's end date; section placement; idempotent reruns; fee structures copied into the new year; timetable conflicts, rollover copy and period clone                                                                                                               |
| boundary            | 31 March 23:30 IST - 1 April 10:00 IST | day one refused at 23:45 IST, accepted at 00:15 IST; dates outside each year refused; tuition with 4 instalments (last on 29 Feb); grade-level bulk preview; class bulk invoice                                                                                                                                                                         |
| months              | every day of the year                  | bulk attendance for 3 sampled sections on every school day (deterministic statuses), holiday probes on a 4th section, payments (early full, on time per instalment, 25 days late, one half payment in March), due-date IST boundary, reminders, half-yearly and annual exams (7-day rule in IST, sessions incl. 29 Feb, candidates, marks, publication) |
| month/term/year end | 23:55 IST                              | attendance report (API = harness = SQL) and school days; dues open and overdue (instalments past their IST due date); trial balance and receivable per invoice; "as of" dues snapshot, replayed at year end; 366-day year report                                                                                                                        |
| rollover:out        | 31 March 23:57 IST - 1 April 10:00 IST | the same rollover checks into the next year, TC for leavers, clean attendance start, dues carried forward                                                                                                                                                                                                                                               |

Exam candidates are 6 students created through the API (version-4 ids):
seeded students cannot be exam candidates (AIT-T05-004).

## Pending fixes

`pending-fixes.json` maps failing cases to findings in
`P/t06-compressed-year/findings.csv` (and AIT-T03-004, the rollover defect
t03 found first); they run and report `pending-fix`. Case ids carry dates of
the default year. After a fix merges, apply
`P/t06-compressed-year/patches/<finding id>.patch` and rerun the suite.
