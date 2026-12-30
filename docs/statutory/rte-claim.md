# RTE 12(1)(c) reimbursement claim sheet

**Report key:** `rte_reimbursement_claim` · **Formats:** XLSX, CSV, PDF · **Status:** `format unverified against official spec`, `needs CA verification`

## Purpose

A claim sheet for the reimbursement a private unaided school receives for children admitted under section 12(1)(c) of the Right of Children to Free and Compulsory Education Act, 2009 (the 25% quota). It lists each RTE child with admission date, attendance in the year and the per-child amount, and lists on an **Export gaps** sheet the children the school must check (left during the year, no attendance, no admission number).

ProctiraERP does not submit the claim. The school files it on its State's RTE portal with its own login. Each State prescribes its own claim form, so check the columns against the State form before filing.

## Who may run it

Admin set (admin, principal, school admin) and the accounts office (accountant, bursar, finance officer). HR, teachers and portal users are refused. A school-bound user may run it only for their own schools.

## Before you run it

Set the school custom field `rteReimbursementPerChildCents` to the per-child amount from your State's notification, in paise as a whole number (for example `1250000` for Rs 12,500). Without it, or with a value that is not a whole number above 0, the report is refused with "RTE per-child reimbursement rate not configured (state notification)" and no run is recorded.

Mark each RTE child with the student custom field `rteQuota` = `true` (or yes, y, 1).

## Filters

| Filter        | Required | Values                                 |
| ------------- | -------- | -------------------------------------- |
| School        | yes      | A school with the per-child amount set |
| Academic year | yes      | The academic period the claim is for   |

## Which children are listed

Students with `rteQuota` set whose enrollment at the school in the period is ENROLLED, or ended (withdrawn, transferred, graduated) inside the period. One row per child: the ENROLLED enrollment when there is one, else the latest.

## Columns

S.No, admission no, student name, class/section, admission date, left on (blank while enrolled), enrolment status, days present, days marked, attendance %, claim amount (Rs).

- **Attendance:** day-level marks at the school inside the period. Holidays and breaks of the academic calendar are not counted. Present = present + late + 0.5 × early departure; excused counts as a marked day only. Attendance % = present ÷ days marked. When a day has two marks, the later one counts. This is the monthly register's rule.
- **Claim amount:** the configured per-child amount for every child. The run preamble gives the number of children and the total.

## Not applied

Section 12(2) limits the reimbursement to the State's per-child expenditure or the amount the school charges, whichever is less. That limit, and any State rule that pro-rates children who joined or left during the year or sets an attendance condition, are not applied. Children who left are listed on the gaps sheet so the school can apply its State's rule. The school's accountant must verify the claim (`needs CA verification`).

Not exported: Aadhaar, income, caste or EWS certificates, parents' details and bank details. Attach these on the State portal.

## Format source

RTE Act, 2009 s.12(1)(c) and s.12(2); Ministry of Education answer to Lok Sabha unstarred question AU2435, <https://sansad.in/getFile/annex/259/AU2435.pdf>, read only through search-result text on 2026-12-29 (it states the "whichever is less" rule and that States notify a per-child cost norm). No State claim form was obtained (the owner named no State), so the layout stays `format unverified against official spec`.
