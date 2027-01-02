# NSP scholarship verification list

**Report key:** `nsp_verification_list` · **Formats:** XLSX, CSV, PDF · **Status:** `format unverified against official spec`

## Purpose

A working list for the school's Institute Nodal Officer (INO), who does the first-level verification of National Scholarship Portal (NSP) applications. It lists the applications of one scholarship program with their NSP application IDs, the student, class and school, and two blank columns ("Verified by institute (Y/N)" and "Remarks") to fill while verifying.

ProctiraERP does not connect to NSP and does not verify anything there. The INO verifies each application on scholarships.gov.in with the institute's own login.

## Who may run it

Admin set (admin, principal, school admin). Accounts, HR, teachers and portal users are refused. A school-bound user sees only the applications of their own schools.

## Filters

| Filter              | Required | Values                                                   |
| ------------------- | -------- | -------------------------------------------------------- |
| Scholarship program | yes      | A program of the tenant (the screen lists your programs) |

Applications listed: those of the program in submitted, under review or approved status. Draft, rejected and withdrawn applications are not listed. Order: school, grade, class, student name.

## Columns

S.No, NSP application ID, ProctiraERP application ID, student name, admission no, class/section, school, UDISE code, application status, submitted on, verified by institute (Y/N) (blank), remarks (blank).

| Field              | Source                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| NSP application ID | the application's `financial_info.nspApplicationId` when set, else the student custom field `nspApplicationId`; missing → gap row |
| Student            | the applicant's student record; an applicant with no current student record → gap row                                             |
| Class / section    | the applicant's ENROLLED enrollment at the application's school, the program's academic period first; none → gap row              |
| School, UDISE code | the application's school; UDISE code from the school custom field `udise`, else the institution code                              |

Only the NSP application ID is read from the application's financial information. Income, bank account, Aadhaar and uploaded documents are not read or exported: check them on NSP.

## Format source

PIB release PRID 2038714, <https://pib.gov.in/PressReleaseIframePage.aspx?PRID=2038714>, read only through search-result text on 2026-12-29: first-level verification is done by the Institute Nodal Officer and the second by the scheme nodal officer at district or State level. The NSP institute FAQs were not read. NSP publishes no import or export file for institute verification that was obtained, so the list stays `format unverified against official spec`.
