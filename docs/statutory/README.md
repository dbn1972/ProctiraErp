# Statutory reports and payroll statutory engine

ProctiraERP builds statutory and board reports from data the school already keeps. It generates files only: nothing is uploaded to a government or board portal, and no output is filed for the school. Every output says where its layout comes from. Money outputs also carry `needs CA verification` until the school's accountant confirms them.

## Labels

| Label                                     | Meaning                                                                                                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format unverified against official spec` | The layout was not checked field by field against an official file specification, either because none was obtained or because the official document is a data-entry form rather than an upload file. |
| `no official format prescribed`           | No authority prescribes a layout (for example the tuition fee certificate).                                                                                                                          |
| `needs CA verification`                   | A money figure (tuition paid, payroll deductions, returns) that the school's chartered accountant must confirm before use.                                                                           |

ProctiraERP never labels an output "compliant", "official" or "ready to file".

## The 15 statutory candidates

Status as of statutory PR-A (`feat/statutory-attendance-fees-udise-poshan`) merged after PR-B6 (payroll statutory engine, #924), updated by PR-B7 (payroll returns, rows 6, 7, 9 and 10) PR-CBSE (`feat/statutory-cbse-loc-registration`, row 3) and PR-C8 (`feat/statutory-apaar-rte-nsp-website-claims`, rows 2, 12 and 14). Final status: 12 candidates have a report path (row 8 the deduction only), rows 4 and 15 and the Professional Tax return are owner items. Evidence for each built row is its `report:statutory:*` (or `report:payroll:*`) case prefix in the t13 suite.

| #   | Candidate                                                           | Status                                                                                                                                                                         | Report / route                                                            | Page                                                       |
| --- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1   | UDISE+ DCF (profile, enrolment, staff, facilities)                  | built, format unverified                                                                                                                                                       | `udise_plus_dcf` (XLSX)                                                   | [udise-plus-dcf.md](udise-plus-dcf.md)                     |
| 2   | APAAR ID template                                                   | built (PR-C8), format unverified; Aadhaar left for the school to enter on UDISE+                                                                                               | `apaar_id_template` (XLSX, CSV); t13 `report:statutory:apaar:`            | [apaar-template.md](apaar-template.md)                     |
| 3   | CBSE LOC / Class IX-XI registration                                 | built, format unverified (upload template only inside the school's CBSE login)                                                                                                 | `cbse_registration_ix_xi`, `cbse_loc_x_xii` (XLSX, CSV)                   | [cbse-registration-loc.md](cbse-registration-loc.md)       |
| 4   | CBSE OASIS / SARAS                                                  | owner item (entered on CBSE portals with the school's login)                                                                                                                   | —                                                                         | —                                                          |
| 5   | Monthly attendance register                                         | built, format unverified                                                                                                                                                       | `attendance_register_monthly` (PDF, XLSX, CSV)                            | [attendance-register.md](attendance-register.md)           |
| 6   | EPF ECR                                                             | built from posted runs (PR-B7), format unverified, needs CA verification                                                                                                       | `GET /api/v1/staff/payroll-returns/epf-ecr` (text)                        | [epf-ecr.md](epf-ecr.md)                                   |
| 7   | ESI monthly contribution                                            | built from posted runs (PR-B7), format unverified, needs CA verification                                                                                                       | `GET /api/v1/staff/payroll-returns/esi-contribution` (XLSX)               | [esi-contribution.md](esi-contribution.md)                 |
| 8   | Professional Tax                                                    | deduction built per tenant and state (PR-B6, needs CA verification, no built-in rates); state return is an owner item (no state named)                                         | payroll register deduction columns (`GET /api/v1/staff/payroll/export`)   | [payroll-statutory-engine.md](payroll-statutory-engine.md) |
| 9   | TDS on salary (24Q / Form 16; Form 138 / 130 from tax year 2026-27) | Form 138 / 24Q quarterly data and Form 130 / 16 Part B built from posted runs (PR-B7; RPU data, not an FVU file; Part A from TRACES), format unverified, needs CA verification | `GET /api/v1/staff/payroll-returns/tds-quarterly`, `/form-130-part-b`     | [tds-form138-form130.md](tds-form138-form130.md)           |
| 10  | Gratuity and bonus registers                                        | built (PR-B7); gratuity is a liability estimate, not an actuarial valuation; bonus only when the school switches it on; needs CA verification                                  | `GET /api/v1/staff/payroll-returns/gratuity-provision`, `/bonus-register` | [gratuity-bonus.md](gratuity-bonus.md)                     |
| 11  | Tuition fee certificate                                             | built, no official format, needs CA verification                                                                                                                               | `tuition_fee_certificate` (PDF, CSV, XLSX)                                | [tuition-fee-certificate.md](tuition-fee-certificate.md)   |
| 12  | RTE reimbursement claim                                             | built (PR-C8), format unverified (State-specific), needs CA verification; per-child amount configured per school                                                               | `rte_reimbursement_claim` (XLSX, CSV, PDF); t13 `report:statutory:rte:`   | [rte-claim.md](rte-claim.md)                               |
| 13  | PM POSHAN daily/monthly counts                                      | built, format unverified                                                                                                                                                       | `pm_poshan_meal_counts` (XLSX, CSV, PDF)                                  | [pm-poshan.md](pm-poshan.md)                               |
| 14  | NSP scholarship verification list                                   | built (PR-C8), format unverified; the INO verifies on NSP with the institute login                                                                                             | `nsp_verification_list` (XLSX, CSV, PDF); t13 `report:statutory:nsp:`     | [nsp-verification.md](nsp-verification.md)                 |
| 15  | State school portal returns (SARAL, Shala Darpan)                   | owner item (state not named)                                                                                                                                                   | —                                                                         | —                                                          |

## Where the reports live

- Screen: **Statutory reports** in the sidebar (`/statutory-reports`).
- API: `GET /api/v1/reports/statutory/catalogue`, `POST /api/v1/reports/statutory/generate`, `GET /api/v1/reports/statutory/runs`, `GET /api/v1/reports/statutory/artifacts/{id}`, `GET /api/v1/reports/statutory/artifacts/{id}/download?token=`.
- Code: `packages/backend/report/src/statutory/` (registry, access, providers, format sources). Runs, artifacts, blobs and signed downloads reuse the report catalogue's tables and code.

## Payroll returns (PR-B7)

The payroll returns (rows 6, 7, 9 and 10) are on the **Payroll statutory returns** page (`/payroll-returns`) for HR officers, staff admins, accountants, bursars, finance officers and school admins, under the gateway resource `payroll-return` (read only). The payroll statutory engine that computes the deductions is described in [payroll-statutory-engine.md](payroll-statutory-engine.md). Upload or file the returns with the school's own EPFO, ESIC and TRACES logins.

## Who may run them

The gateway resource `statutory-report` admits admin, principal, accountant, bursar and finance officer. The report package then decides each report:

| Report                                                                                                                  | Roles                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Monthly attendance register, UDISE+ DCF, PM POSHAN, CBSE registration and LOC, APAAR ID template, NSP verification list | admin set (admin, principal, school admin)     |
| Tuition fee certificate, RTE reimbursement claim                                                                        | admin set, accountant, bursar, finance officer |

Teachers, HR roles, the registrar, the examinations officer and portal users (parents, guardians, students) are refused. A non-admin sees only the statutory runs they started. Download links are signed for the tenant, the artifact and the person who generated it. Statutory reports cannot be scheduled.

### School scope (multi-school groups)

A user assigned to particular schools (a school's principal or accountant, whose sign-in lists their schools) can run statutory reports only for those schools. Choosing another school, a class of another school, or a student with no enrollment in the user's schools gives "not found", and no run is recorded. Such a user sees and downloads only the statutory runs they started, and statutory runs do not appear for them in the general report run list. Board and group administrators, and users not tied to particular schools, can run and see the reports for every school of the group.

For a school-bound user the tuition fee certificate lists only students enrolled in that user's schools. The amount still counts every tuition payment the student made in the year, including payments to another school of the same group.

Every generate and download writes an audit event with the report key, format, artifact and run ids, never row values. Statutory reports are never built from demo data.

## Data the reports read from custom fields

The schema has no columns for some statutory attributes. The reports read them from these `custom_data` keys, which an admin captures with the custom-field engine. The first name is the documented key; the others are accepted aliases. A missing value is reported (on the UDISE+, CBSE, APAAR, RTE and NSP export-gaps sheets) rather than guessed.

| Record      | Key (aliases)                                                                                                                                                                               | Used by                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Student     | `category` (`socialCategory`): General, SC, ST, OBC                                                                                                                                         | UDISE+ enrolment, CBSE                       |
| Student     | `cwsn` (`disabilityType`)                                                                                                                                                                   | UDISE+ enrolment (CWSN column), CBSE         |
| Student     | `fatherName`, `motherName`, `guardianName`, `minority`, `singleGirlChild`, `apaarId` (12 digits), `cbseSubjectCodes` (3-digit codes, comma-separated or a list), `cbseRegistrationNo` (LOC) | CBSE registration and LOC                    |
| Student     | `admissionNo` (`admissionNumber`); the admission number field wins when set                                                                                                                 | register, tuition certificate                |
| Student     | `rollNumber`                                                                                                                                                                                | register (row order)                         |
| Student     | `pen`, `apaarId`, `motherName`, `fatherName`                                                                                                                                                | APAAR ID template                            |
| Student     | `rteQuota` (true/yes/y/1)                                                                                                                                                                   | RTE reimbursement claim                      |
| Student     | `nspApplicationId` (when the application holds none)                                                                                                                                        | NSP verification list                        |
| Student     | `religion`, `bpl`, `motherTongue`                                                                                                                                                           | documented, not used by any report yet       |
| Staff       | `gender` (the staff record has no gender column)                                                                                                                                            | UDISE+ staff                                 |
| Institution | `udise` (`udiseCode`); otherwise the institution code                                                                                                                                       | every report header                          |
| Institution | `district`, `block`, `locationType`, `pinCode`, `schoolType`, `medium`, `established`, `shift`, `headmaster`, `cbseAffiliationNo`                                                           | UDISE+ section 1A                            |
| Institution | `udiseFacilities.<key>` (see the UDISE+ page)                                                                                                                                               | UDISE+ section 2                             |
| Institution | `pmPoshanEligibleGradeCodes` (list of grade codes)                                                                                                                                          | PM POSHAN                                    |
| Institution | `cbseAffiliationNo`, `cbseSchoolNo`                                                                                                                                                         | CBSE registration and LOC (preamble, gaps)   |
| Institution | `rteReimbursementPerChildCents` (paise, whole number above 0, from the State notification)                                                                                                  | RTE reimbursement claim (refused when unset) |

Aadhaar numbers are never stored or exported.

## Owner and accountant items

- Confirm the decisions recorded as "confirm at E4" in the owner decisions file (statutory program items g to v).
- The school's accountant (CA) must verify the tuition fee certificate before it is issued to parents.
- Uploading to UDISE+ (including APAAR generation), PM POSHAN MIS, the CBSE registration/LOC portal, the State RTE portal, NSP and other portals needs the school's own credentials. No portal integration is built.
- Set the RTE per-child amount from your State's notification, and have the accountant check the RTE claim against the s.12(2) "whichever is less" rule and any State pro-rating.
- Check the CBSE export columns against the Excel file the CBSE portal offers in the school's login (not obtained by ProctiraERP) before entering the data.
