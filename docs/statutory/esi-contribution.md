# ESI monthly contribution

**Status: built; format unverified against official spec; needs CA verification.** No official ESIC template was obtained. Upload with your own ESIC employer login.

## What it is

`GET /api/v1/staff/payroll-returns/esi-contribution?month=YYYY-MM` returns a single-sheet XLSX with one row per insured person on the **posted** run of the month (staff with ESI wages, plus covered staff with an IP number and no paid days):

| Column                                                   | From                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| IP Number                                                | staff Statutory tab (10 digits)                                                                              |
| IP Name                                                  | staff name                                                                                                   |
| No of Days for which wages paid/payable during the month | payable days on the posted run                                                                               |
| Total Monthly Wages                                      | the engine's ESI wages (rupees, number cell)                                                                 |
| Reason Code for Zero workings days                       | left blank: Proctira does not hold the reason; listed in the summary gaps when days are 0 or the person left |
| Last Working Day                                         | the offboarding date when it falls in the month (DD/MM/YYYY)                                                 |

## Rules

- ESI applies only when the school switched it on in statutory settings (coverage of schools depends on the state).
- Only posted months (409 otherwise). An insured person without an IP number refuses the file (422, staff ids only). The summary lists them without producing the file, with totals of wages and employee and employer contributions.
- Half days: when paid days are not a whole number the summary asks you to check the day count before upload.

## Source and version

ESIC contribution rules <https://esic.gov.in/contribution> (fetched 2026-12-28) give rates and periods only. The column list is from secondary descriptions of the portal's monthly contribution template; the template itself is inside the employer portal and was not obtained. Format file: `packages/backend/staff/src/statutory/returns/formats/esi-contribution.ts`.

## Who can use it

As for the [EPF ECR](epf-ecr.md). Evidence: `returns/esi-contribution.test.ts`; live `report:statutory:esi:<month>:{missing-ip-refused,rows}`.
