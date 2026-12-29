# Gratuity provision and bonus register

**Status: built; needs CA verification.** The gratuity register is a simple liability estimate, not an actuarial valuation (AS 15 / Ind AS 19). The bonus register is labelled "format unverified against official spec".

## Gratuity provision

`GET /api/v1/staff/payroll-returns/gratuity-provision?asOf=YYYY-MM-DD` returns a single-sheet XLSX, one row per staff member with a contract started on or before the date (staff offboarded before the date are left out):

- Service runs from the earliest contract start to the date, in years, months and days. Breaks in service are not detected.
- Years counted = completed years, plus one when the part year exceeds six months (Payment of Gratuity Act, 1972 s.4(2)).
- Eligible (payable on separation) after five years, or four years and at least 240 calendar days in the fifth (working days are not held); a fixed-term contract after one year from 21-11-2025 (Code on Social Security, 2020).
- Amount = monthly Basic + DA of the contract in force (read from the contracts at download time, not from a posted run) × 15 / 26 × years counted, nearest rupee, capped at Rs 20,00,000. "Accrued" is shown for everyone, "payable if separated" only when eligible. Without Basic + DA on the contract the amounts are blank and the summary lists the staff record.
- The Code's wage rule (allowances above 50% of pay added to wages) is not applied. Death or disablement before five years is not modelled.

Rules: `packages/backend/staff/src/statutory/rules/gratuity.json` (versions from 29-03-2018 and 21-11-2025, each with its source).

## Bonus register

`GET /api/v1/staff/payroll-returns/bonus-register?financialYear=YYYY-YY` (April to March) works only when the school has switched bonus on in **Payroll statutory settings** with a rate (8.33% to 20%) and a calculation ceiling (Rs 7,000 or the state minimum wage, whichever is higher; the school enters it). Otherwise it answers `422 Bonus not configured`. A ceiling below the s.12 floor of Rs 7,000 (`minCalculationCeilingCents` in `rules/bonus.json`) is also refused with `422`: "the calculation ceiling must be at least Rs 7,000 (or the state minimum wage if higher)". The system does not hold state minimum wages, so checking a higher state figure is the school's job. The settings version in force on 31 March of the year is used.

Per staff member on the posted runs of the year: salary for a month = contract Basic + DA (read from the contracts at download time; paid days come from the posted run) × paid days / days in the month; a month counts only when the full-month Basic + DA is within Rs 21,000, and its salary is capped at the calculation ceiling; eligible with at least 30 days worked; bonus = rate × the capped salaries, nearest rupee. Allocable surplus, set-on/set-off and the Rs 100 minimum are not computed.

**Applicability.** Section 32(v)(b) of the Payment of Bonus Act, 1965 excludes employees of universities and other educational institutions. Whether your school must pay statutory bonus (now under the Code on Wages, 2019) is for your CA to decide; bonus is off until you switch it on.

Rules: `rules/bonus.json`. It has one open-ended version under the Payment of Bonus Act, 1965. The transition to the Code on Wages, 2019 is not modelled. The Payment of Bonus Rules, 1975 register layouts (Forms A, B, C) were not obtained.

## Both registers

Single-sheet XLSX ending with the note row "format unverified against official spec; needs CA verification". Same roles, audit and headers as the [EPF ECR](epf-ecr.md). Evidence: `returns/gratuity.test.ts` (vector G1: 10 years 7 months at Rs 30,000 → Rs 1,90,385), `returns/bonus.test.ts`; live `report:statutory:gratuity:<asOf>:rows`, `report:statutory:bonus:{not-configured-refused,configured:rows}`.
