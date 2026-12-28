# Payroll statutory engine (EPF, ESI, Professional Tax, TDS)

**Status: needs CA verification.** Every rate, threshold, rounding rule and calculation on this page must be checked by the school's chartered accountant before payroll is paid or any return is filed. Nothing here is a claim of statutory compliance.

The engine adds statutory deductions to the monthly payroll register (`GET /api/v1/staff/payroll/export`). The statutory returns built on it (EPF ECR, ESI contribution file, TDS quarterly data, Form 16/130 Part B, gratuity, bonus) are a separate change (PR-B7) and are not described here.

## What it calculates

| Item                                               | Applies when                                                                                                                   | Base                                                                                                                        | Result on the register row                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| EPF (employee 12%, EPS 8.33%, employer = EE − EPS) | The staff member has a statutory profile with **EPF member** on                                                                | Basic + DA (contract field), pro-rated by payable days; the contract gross when Basic + DA is not entered (the row says so) | `epfWagesCents`, `epsWagesCents`, `edliWagesCents`, `epfEmployeeCents`, `epsCents`, `epfEmployerCents`, `ncpDays` |
| ESI (employee 0.75%, employer 3.25%)               | The school switched ESI on in its statutory settings, and the wage at the start of the contribution period is within the limit | Gross less loss of pay                                                                                                      | `esiWagesCents`, `esiEmployeeCents`, `esiEmployerCents`                                                           |
| Professional Tax                                   | The profile names a state code and the school entered a slab table for that state                                              | Gross less loss of pay                                                                                                      | `ptCents`; otherwise 0 and the note `PT not configured`                                                           |
| TDS on salary                                      | Every staff member with a profile                                                                                              | Projected salary income for the tax year                                                                                    | `tdsCents`                                                                                                        |

Only staff with a statutory profile get any of these. Rows of other staff are unchanged, and when no staff member has a profile the register CSV is byte-identical to the one before this change. When any row has statutory values, the response carries `statutoryNotice: "needs CA verification"` and the CSV gets these columns after `payableDays`: `epfWagesCents, epfEmployeeCents, epsCents, epfEmployerCents, esiWagesCents, esiEmployeeCents, esiEmployerCents, ptCents, tdsCents, statutoryNotes`. All amounts are integer paise.

`deductionsCents` = loss of pay + employee EPF + employee ESI + PT + TDS. Employee shares post to the existing `payroll_deductions` ledger account. Employer EPF/EPS and ESI shares are shown on the register but are **not journaled**, so the trial balance accounts are unchanged. Deductions never exceed gross: if they would, TDS is reduced first, then PT, then ESI, then EPF, and the row says `deductions capped at gross (...)`.

Each statutory row records the rule versions used (`ruleVersions.epf`, `.esi`, `.tds`) and the school's settings version (`ruleVersions.settings`).

## Central rules: versioned, effective-dated config

The rates are not code constants. They live in `packages/backend/staff/src/statutory/rules/{epf,esi,tds}.json`. Each version has `effectiveFrom`, `effectiveTo`, its values and a `source` (title, URL, retrieved date, status, note). The loader (`rule-registry.ts`) refuses gaps, overlaps, versions without a source and dates or tax years with no version.

| Rule | Version          | In force                                                      | Values                                                                                                                                                                                                                                                                                                                                                                                                                            | Source (status)                                                                                                                                                                                                                                                 |
| ---- | ---------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| EPF  | `epf-2014-09-01` | 01-09-2014 to 16-09-2026                                      | Wage ceiling Rs 15,000; EE 12%; EPS 8.33%; EDLI 0.5% and admin 0.5% (informational); EPS stops at age 58; nearest rupee                                                                                                                                                                                                                                                                                                           | EPF Scheme para 2(f) as amended by G.S.R. 609(E), 22-08-2014; https://www.epfindia.gov.in/site_en/Contributions.php (secondary: not re-fetched; epfindia.gov.in returned 404 via epfo.gov.in on 2026-12-28)                                                     |
| EPF  | `epf-2026-09-17` | from 17-09-2026                                               | Wage ceiling Rs 25,000; rates unchanged                                                                                                                                                                                                                                                                                                                                                                                           | PIB release 23-09-2026, https://www.pib.gov.in/PressReleasePage.aspx?PRID=2313790 (fetched 2026-12-28); S.O. 5109(E) dated 17-09-2026                                                                                                                           |
| ESI  | `esi-2019-07-01` | from 01-07-2019                                               | EE 0.75%, ER 3.25%; wage limit Rs 21,000 (Rs 25,000 for a person with disability); EE exempt at an average daily wage of Rs 176 or less; periods 1 Apr–30 Sep and 1 Oct–31 Mar; each share rounded up to the next rupee                                                                                                                                                                                                           | https://esic.gov.in/contribution and https://esic.gov.in/coverage (fetched 2026-12-28); rounding up is common practice (needs CA verification)                                                                                                                  |
| TDS  | `tds-2025-26`    | FY 2025-26 (Income-tax Act, 1961, s.192; Form 24Q / Form 16)  | New regime: nil to Rs 4 lakh, 5% to 8L, 10% to 12L, 15% to 16L, 20% to 20L, 25% to 24L, 30% above; standard deduction Rs 75,000; s.87A rebate up to Rs 60,000 at total income up to Rs 12 lakh with marginal relief. Old regime: nil to 2.5L, 5% to 5L, 20% to 10L, 30% above; standard deduction Rs 50,000; rebate up to Rs 12,500 at up to Rs 5 lakh; 80C cap Rs 1.5 lakh. Cess 4%; income and tax rounded to the nearest Rs 10 | incometax.gov.in "Salaried Individuals for AY 2026-27", https://www.incometax.gov.in/iec/foportal/help/individual/return-applicable-1 (fetched 2026-12-28)                                                                                                      |
| TDS  | `tds-2026-27`    | TY 2026-27 (Income-tax Act, 2025, s.392; Form 138 / Form 130) | Same slabs and deductions as 2025-26                                                                                                                                                                                                                                                                                                                                                                                              | Income-tax Act, 2025 and Income-tax Rules, 2026 (G.S.R. 198(E), 20-03-2026); https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-09/Notification-no-121-2026.pdf (secondary: slabs from secondary sources only; form names from search snippets) |

A rule change is a new version in the JSON file with its source, followed by the unit tests. A month that straddles a change (September 2026 for the EPF ceiling) is weighted by calendar days, as in the EPFO FAQ illustration.

## How each item is computed

**EPF.** Earned Basic + DA = monthly Basic + DA × payable days ÷ days in month. Capped wages = Σ over rule segments of min(earned, segment ceiling) × segment days ÷ days in month. EPF wages are the capped wages when the school restricts EPF to the ceiling (the default), otherwise the full earned wages; EPS and EDLI wages are always capped. Wages and each share are rounded to the nearest rupee. EPS is 0 and ER = EE when the member is not EPS-eligible or is 58 or older on the first of the month. NCP days = days in month − payable days, with an unpaid half day counted as a whole day.

**ESI.** Coverage for a contribution period is decided by the contract's monthly gross at the start of the period (or at joining); a member covered at the start stays covered for the period even if pay rises. The employee share is 0 when gross less loss of pay ÷ payable days ≤ Rs 176; the employer share is still due.

**Professional Tax.** No state's rates are built in, because the owner named no state. The slab table is per school and per state code, entered on **Staff > Payroll > Statutory settings**. Without a table the deduction is 0 and the row says `PT not configured`. A table must start at Rs 0, be contiguous and end with an open-ended row; a gender-specific table, if entered, applies to staff of that gender. A February amount can differ from the monthly amount.

**TDS.** Projected income = previous-employer income + taxable salary posted earlier in the tax year + this month's gross less loss of pay + this month's full gross × the months left after it (0 when the staff member leaves this month). Deductions: the regime's standard deduction; in the old regime also Professional Tax, 80C (declared + employee EPF, capped at Rs 1.5 lakh), 80D, HRA exemption and other declared amounts. Monthly TDS = (annual tax − TDS already deducted here and by a previous employer) ÷ months left including this one, nearest rupee, never negative. Months of the tax year with no posted run in the system count as nil income, so a member paid outside the system for part of the year needs the previous-employer fields.

**Not computed (stated on the row or here):**

- Surcharge: when projected taxable income is above Rs 50 lakh, no TDS is deducted automatically and the row says `tds: manual computation required (surcharge not computed)`.
- A tax year with no rule version: TDS is 0 and the row says `tds: no rule for tax year …; not computed`.
- Old-regime senior and super-senior citizen exemption limits, perquisites, arrears and other income.
- Employer contributions are not posted to the ledger.

## School settings, profiles and declarations

| Screen / API                                                                                   | Who can write                                             | Who can read                                                                                         |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Staff > Payroll > Statutory settings** (`GET/POST /api/v1/staff/payroll/statutory-settings`) | HR officer, staff admin, school administrators, principal | HR officer, staff admin, school administrators, principal (see the note below on finance roles)      |
| Staff profile **Statutory** tab (`GET/PUT /api/v1/staff/:id/statutory-profile`)                | Same as above; registrar and admissions officer cannot    | Same; PAN, UAN and ESI IP number are masked to the last 4 characters for roles that cannot edit them |
| Tax declaration (`GET/PUT /api/v1/staff/:id/tax-declarations/:taxYear`)                        | Same as above                                             | Same                                                                                                 |

Finance roles: the staff package lets bursar and finance officer read (masked), as it does for the payroll register, but the API gateway grants those roles no staff access today, so through the gateway they are refused, exactly as for the payroll register. The returns change (PR-B7) adds a dedicated gateway resource for them.

Settings are append-only versions effective from the first day of a month; a payroll month uses the version in force on its first day. Settings are tenant-wide, so a school-scoped HR officer is refused. Every write is audit-logged with field names, booleans, state codes and versions only; PAN, UAN, ESI IP numbers and amounts are never written to the audit log. All tables are tenant-scoped under row-level security (db/sql/384, 385).

## How to enter Professional Tax for your state

1. Get the current slab table from your state's Professional Tax notification. Your CA should confirm it.
2. Open **Staff > Payroll > Statutory settings**, choose the month it applies from, and select **Add state PT table**.
3. Enter the two-letter state code (for example `KA`), then one row per slab: From (Rs), To (Rs, blank for "and above"), PT per month and, if the state charges a different amount in February, the February amount. "To" covers up to the rupee, so 0–9,999 and 10,000–14,999 are contiguous.
4. Save as a new version. On each staff member's **Statutory** tab, set **PT state code** to the same code.

## Golden test vectors

The calculator tests (`packages/backend/staff/src/statutory/{epf,esi,tds,pt}.test.ts`) were written first and failed against stubs before the implementation (pr-b6/failing-first.txt). No official EPFO, ESIC or CBDT worked example could be fetched, so the vectors are derived from the official rates above or reproduced from secondary sources, as labelled.

| Id      | Case                         | Expected                                           | Provenance                                       |
| ------- | ---------------------------- | -------------------------------------------------- | ------------------------------------------------ |
| E1      | Basic + DA 15,000, Oct 2026  | wages 15,000; EE 1,800; EPS 1,250; ER 550          | derived                                          |
| E2      | 30,000, Oct 2026, restricted | wages 25,000; EE 3,000; EPS 2,083; ER 917          | derived; EPS max per EPFO FAQ (engagehrms/KPMG)  |
| E3      | 20,000, Sep 2026 (split)     | wages 17,333; EE 2,080; EPS 1,444; ER 636          | EPFO FAQ illustration (EY Sep 2026 / engagehrms) |
| E4      | 20,000, Aug 2026             | wages 15,000; EE 1,800; EPS 1,250; ER 550          | derived                                          |
| E5      | 12,000, 30 days, 3 LOP       | wages 10,800; EE 1,296; EPS 900; ER 396; NCP 3     | secondary (engagehrms)                           |
| E6 / E7 | age 58 / not EPS-eligible    | EPS 0; ER = EE                                     | derived                                          |
| S1      | wages 20,000                 | EE 150; ER 650                                     | derived                                          |
| S2      | wages 15,333                 | EE 115; ER 499                                     | derived (round up)                               |
| S3      | 21,001 at period start       | not covered                                        | derived                                          |
| S4      | PwD, 24,000                  | EE 180; ER 780                                     | derived                                          |
| S5      | 4,500 for 26 days            | EE 0; ER 147                                       | derived                                          |
| T1      | new, gross 15,00,000         | tax 97,500; April TDS 8,125                        | derived                                          |
| T2      | new, gross 12,75,000         | 0 (rebate)                                         | derived                                          |
| T3      | new, taxable 12,10,000       | 10,400 (marginal relief)                           | derived                                          |
| T4      | old, gross 10L, 80C 1.5L     | 75,400                                             | derived                                          |
| T5      | old, gross 5.5L              | 0 (rebate)                                         | derived                                          |
| T6      | new, raise in October        | Oct–Mar TDS 12,025                                 | derived                                          |
| T7      | taxable above 50L            | no TDS, flagged                                    | derived                                          |
| T8      | old, EPF counts toward 80C   | capped at 1.5L                                     | derived                                          |
| PT      | test-only state `ZZ`         | 0 / 150 / 200, Feb 300; none → `PT not configured` | test fixture, not a real state                   |

The t13 nightly harness (`tools/aitest/src/tracks/t13-statutory-reports`) recomputes the statutory columns independently from the same rule files and reconciles every profiled row (`report:payroll:statutory:*`).
