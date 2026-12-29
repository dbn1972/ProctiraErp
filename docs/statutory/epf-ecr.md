# EPF ECR (monthly member file)

**Status: built; format unverified against official spec; needs CA verification.** Nothing here claims compliance with the EPFO portal's validation. Upload the file with your own EPFO employer login.

## What it is

`GET /api/v1/staff/payroll-returns/epf-ecr?month=YYYY-MM` returns a plain-text file with one line per PF member on the **posted** payroll run of the month, fields separated by `#~#`, no header line, `\n` line ends:

| #   | Field                            | From                                                                                     |
| --- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | UAN                              | staff Statutory tab (12 digits)                                                          |
| 2   | Member name                      | staff name; characters other than letters, digits, space, `.`, `'` and `-` become spaces |
| 3   | Gross wages                      | gross less loss of pay (whole rupees)                                                    |
| 4-6 | EPF, EPS and EDLI wages          | the payroll engine's values on the posted run                                            |
| 7   | EPF contribution (employee, 12%) | posted run                                                                               |
| 8   | EPS contribution (8.33%)         | posted run                                                                               |
| 9   | EPF-EPS difference (employer)    | posted run                                                                               |
| 10  | NCP days                         | posted run                                                                               |
| 11  | Refund of advances               | always 0 (not held)                                                                      |

Amounts are whole rupees (nearest rupee). The values are the ones the payroll engine stored when the month was posted ([payroll-statutory-engine.md](payroll-statutory-engine.md)); nothing is recalculated.

## Rules

- Only posted months: an unposted month answers `409 Post the payroll for <month> first`.
- A PF member without a UAN refuses the whole file (`422`), listing staff ids only. Check first with `GET .../epf-ecr/summary?month=` (or **Check** on the page), which lists the missing UANs without producing the file.
- The summary also gives totals, the EPF establishment code from statutory settings, and a note when deductions were capped at gross on the register.
- The file name ends `_format-unverified.txt`; the response carries `X-Proctira-Format-Status: format unverified against official spec` and `X-Proctira-Verification: needs CA verification`.

## Source and version

EPFO, "Integrated Challan cum Return" file structure for employers, <https://www.epfindia.gov.in/site_docs/PDFs/OnlineECR_PDFs/ECR_ForEmployers_FileStructure---2.pdf>. Only the search-result text was read (2026-12-28 and 2026-12-29): plain text, one line per member, `#~#` separator. The PDF redirects to epfo.gov.in and returns 404. The 11-field order of the ECR 2.0 monthly file is from secondary sources (accountant-ai.com, "PF ECR File Format in Excel", 19-11-2026; engagehrms, 11-11-2026). Format file: `packages/backend/staff/src/statutory/returns/formats/epf-ecr.ts`.

## Who can use it

HR officer, staff admin, accountant, bursar, finance officer and the school admins (admin, principal). Registrar, admissions officer, teachers and portal users get 403. School-scoped users get 403 (the return is tenant-wide). Every download writes one audit entry (`payroll.return.generate`: kind, period, format, row count; never a UAN).

## Evidence

Golden lines E1, E3 and E5 (`returns/epf-ecr.test.ts`, failing first); live reconciliation `report:statutory:epf-ecr:<month>:{missing-uan-refused,lines,separator}` in the t13 harness.
