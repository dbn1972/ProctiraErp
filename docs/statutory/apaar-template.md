# APAAR ID data template

**Report key:** `apaar_id_template` · **Formats:** XLSX, CSV · **Status:** `format unverified against official spec`

## Purpose

A checklist file for the school before it generates APAAR IDs. It lists every student enrolled at the school in the chosen academic period with the details the APAAR FAQ names as mandatory, the APAAR ID already held (if any) and the parent consent recorded in ProctiraERP. Every missing or invalid value goes on an **Export gaps** sheet so the school can correct its records first.

ProctiraERP does not generate APAAR IDs and does not connect to UDISE+. The school generates APAAR IDs in the UDISE+ portal's APAAR module with its own login.

## Who may run it

Admin set (admin, principal, school admin). Accounts, HR, teachers and portal users are refused. A school-bound user may run it only for their own schools.

## Filters

| Filter          | Required | Values                                   |
| --------------- | -------- | ---------------------------------------- |
| School          | yes      | Any school of the tenant (in your scope) |
| Academic period | yes      | The session the students are enrolled in |

Students: those ENROLLED in that period at that school, in every grade. Withdrawn, transferred and graduated enrollments are not listed.

## Sheets

| Sheet         | Content                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Students`    | S.No, admission no, class/section, PEN, student name (as per school records), date of birth (DD/MM/YYYY), gender, mother's name, father's name, APAAR ID (if already generated), parent consent for APAAR, then three header-only columns: name as per Aadhaar, Aadhaar number and mobile number (all blank). |
| `Export gaps` | One row per student and missing or invalid value: student ID, admission no, field, problem (Missing, Invalid, Not given), detail and where to capture it.                                                                                                                                                     |
| `About`       | Format source, URL, version, retrieved date, status label, the run preamble (school, period, counts) and notes.                                                                                                                                                                                               |

CSV gives the `Students` sheet only, followed by the label row `# format unverified against official spec`.

## Where each value comes from

| Field          | Source                                                                                                                                                                                                                                                    | Gap when                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| PEN            | student custom field `pen`                                                                                                                                                                                                                                | missing (the FAQ says PEN is mandatory)                 |
| Student name   | student first and last name                                                                                                                                                                                                                               | missing                                                 |
| Date of birth  | student date of birth                                                                                                                                                                                                                                     | missing                                                 |
| Gender         | student gender: male/m/boy → Male, female/f/girl → Female, transgender/t → Transgender                                                                                                                                                                    | missing, or any other value (Invalid, exported as held) |
| Mother's name  | student custom field `motherName`                                                                                                                                                                                                                         | missing                                                 |
| Father's name  | student custom field `fatherName`                                                                                                                                                                                                                         | missing                                                 |
| APAAR ID       | student custom field `apaarId`                                                                                                                                                                                                                            | held but not 12 digits (Invalid, exported as held)      |
| Parent consent | the current version of the student's parent consents of type "data sharing" or "other" whose title contains the word APAAR: approved → Given, denied → Refused, revoked → Withdrawn, pending → Pending; differing current versions → `Conflicting: a / b` | no 12-digit APAAR ID held and consent is not Given      |
| Admission no   | the admission number field, else custom field `admissionNo`                                                                                                                                                                                               | not checked                                             |

Only these custom-data keys are read from the database. Other keys a school may have added (for example an Aadhaar number or income) are never read or exported.

## Not exported

Aadhaar number, name as per Aadhaar and mobile number. Aadhaar is seeded by the school on the UDISE+ portal; ProctiraERP does not store it. The name in UDISE+ must match the name as per Aadhaar for APAAR generation, so check the name column against Aadhaar before generating.

## Format source

APAAR FAQs, <https://apaar.education.gov.in/faqs>, web page with no version or date printed, retrieved 2026-12-29. The FAQ lists the mandatory student details (PEN, name, date of birth, gender, mobile number, mother's and father's names, name as per Aadhaar, Aadhaar number), says the APAAR ID is 12 digits and that a minor needs parental consent. No upload file layout was published there, so the column order is ProctiraERP's and the output stays `format unverified against official spec`.

## Known limits

- A school whose PEN values are not captured gets a gap row for every student.
- Consent is read from parent consents whose title names APAAR; consents with another title or type are not counted.
- The PEN format is not checked (no official pattern was obtained).
