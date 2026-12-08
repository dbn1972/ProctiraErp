# t13 statutory and report accuracy

Reconciles every report and board export the code serves against the source rows, row by row, on seeded data, and lists the statutory returns that have no code path.

## Run

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t13-statutory-reports --out <dir>   # core stack, ~15 min
pnpm --filter @proctira/aitest test -- src/tracks/t13-statutory-reports      # unit tests (PR CI)
```

Cadence: nightly (`suite.json`), through `.github/workflows/aitest-scheduled.yml`. The gateway gets `SIS_BOARD_EXPORT_DIR` and `SIS_TRANSCRIPT_DIR` under the stack's project dir, so board packs and transcripts are written inside the throwaway state dir.

Outputs in `<dir>`: `results.md`/`results.json`, `findings.csv`, `case-findings.json`, `evidence.json` (row counts per report, seeded data), `report-inventory.json` and `gaps.md`.

## What it does

| Step               | File                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inventory and gaps | `discover.ts`             | `REPORT_FAMILIES` (13 report/export families) proven by source marker and live OpenAPI route. `STATUTORY_CANDIDATES` (15 Indian statutory/board returns) searched in non-test source under `packages/ apps/ workers/ db/sql/ tools/scripts/`; data-capture fields and `apps/public-website` claims are reported separately.                                                                                                                                    |
| Seed               | `seed-extra.ts`           | Through the API where one exists: fee invoices and part payments (incl. due dates at IST midnight), attendance statuses Sunrise lacks plus a declared holiday, four staff contracts with absences/half days in the previous month, a published exam. The multi-board cert tenant comes from `db/seeds/002-005` (as the migrator) plus locked/published grades for board cohorts (pass-mark edges, letter-only subject, draft-only subject, duplicate entries). |
| Catalogue          | `reconcile/catalogue.ts`  | 5 reports × CSV (cell-level), XLSX (cell values and types), PDF (text-level only: header labels and first-column values drawn).                                                                                                                                                                                                                                                                                                                                |
| Attendance         | `reconcile/attendance.ts` | Export at institution, class and student scope; totals, every status count, both percentages, per-student rows, holiday excluded.                                                                                                                                                                                                                                                                                                                              |
| Fees               | `reconcile/fees.ts`       | Dues (JSON now and `asOf`, CSV), trial balance (accounts, balanced, cash = net collections), receipts register.                                                                                                                                                                                                                                                                                                                                                |
| Payroll            | `reconcile/payroll.ts`    | Staff attendance summary; payroll register rows (PRC-M370 LOP), CSV = JSON, totals, persisted run, `?replace=true`. No PF/ESI/PT/TDS columns exist.                                                                                                                                                                                                                                                                                                            |
| Boards             | `reconcile/board.ts`      | Per board pack: header = pack spec, cohort = every board-ready candidate, every cell, exam-results JSON, HTML rows, pack JSON + checksum header, tenant-only. Gradebook report card and transcript for one candidate.                                                                                                                                                                                                                                          |

Expected rows are recomputed in `recompute.ts` from the rules the code and owner decisions state (not by calling the code under test). Source SQL runs as the bootstrap superuser in a READ ONLY transaction, always filtered by tenant id.

## Failing assertions

Each failing case is attached to a root cause in `findings-catalogue.ts` and becomes one finding row. Its case id goes into `pending-fixes.json` (reported `pending-fix`, not failed); `P/t13-statutory-reports/patches/<finding id>.patch` removes those entries so the restore step re-asserts them after the fix merges.
