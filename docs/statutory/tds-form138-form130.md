# TDS on salary: Form 138 / 24Q quarterly data and Form 130 / 16 Part B

**Status: built; format unverified against official spec; needs CA verification.** This is data for the Return Preparation Utility, not an FVU file, and a statement of the Part B figures, not the prescribed form. File with your own TRACES / e-filing login.

## Forms by tax year

From tax year 2026-27 the Income-tax Act, 2025 applies: salary TDS is under s.392, the quarterly statement is **Form 138** and the certificate is **Form 130**. For 2025-26 and earlier (Income-tax Act, 1961, s.192) they are **Form 24Q** and **Form 16**. The form names come from `rules/tds.json` per tax year.

## Quarterly data

`GET /api/v1/staff/payroll-returns/tds-quarterly?taxYear=YYYY-YY&quarter=Q1..Q4[&part=deductees|salary-details]`

- `part=deductees` (default): one row per staff member with a statutory profile per posted month of the quarter: PAN, name, month, amount paid (salary counted for TDS: gross less loss of pay), TDS, date of payment, regime. The date of payment is the last day of the month because actual payment dates are not held.
- `part=salary-details` (Q4 only): one row per employee for the whole tax year: gross salary, previous-employer income, standard deduction, professional tax, 80C (including employee EPF, capped), 80D, HRA exemption, other deductions, taxable income, tax, rebate u/s 87A, cess, tax payable, TDS by this and previous employers.
- **Tax regime.** Each posted month records the regime its TDS was computed under. Both parts use that recorded regime, not the employee's current profile, so a later regime change does not alter an earlier year's figures. For a year whose posted months disagree, the latest recorded regime is used, and the row is flagged "tax regime differs between posted months ... CA to confirm". Months posted before the regime was recorded fall back to the current profile regime, and the summary lists a `taxRegime` gap.
- All three months of the quarter must be posted (409 names the first unposted month). A missing PAN does not block the file: the cell is blank and the summary lists it ("PAN not on file (higher-rate rule not applied)").
- The summary gives the deductor TAN and name from statutory settings and the notes "Challan details are not held" and "Data for the Return Preparation Utility; not an FVU file".

## Form 130 / 16 Part B

`GET /api/v1/staff/payroll-returns/form-130-part-b?taxYear=YYYY-YY[&staffId=]` returns a PDF, one page per employee with statutory deductions in the posted months of the year: the figures of Part B (as in the salary details above) from the posted runs and the tax declaration, computed with the same deductions and tax steps as the payroll engine, under the regime recorded on the posted months (see "Tax regime" above). A year with fewer than 12 posted months says "N of 12 months posted: figures to date". Surcharge cases (taxable income above Rs 50 lakh) say "manual computation required". The footer reads "Part A must be downloaded from TRACES · needs CA verification · format unverified against official spec".

## Sources and versions

Income-tax Rules, 2026 (G.S.R. 198(E), 20-03-2026) and the incometax.gov.in TDS pages, read through search-result text on 2026-12-28; slab values are in `rules/tds.json` with their own sources ([payroll-statutory-engine.md](payroll-statutory-engine.md)). The RPU/FVU layout and the prescribed Part B layout were not obtained. Format files: `returns/formats/tds-quarterly.ts`, `returns/formats/form130-part-b.ts`.

## Evidence

`returns/annual-salary.test.ts` (vectors T1, T2, T4 on posted figures), `returns/tds-quarterly.test.ts`, `returns/form130-part-b.test.ts`; live `report:statutory:tds-quarterly:<TY>:<Q>:{not-posted-409,deductees}` and `report:statutory:form130:<staff>:pdf:text`.
