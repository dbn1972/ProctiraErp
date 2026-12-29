# CBSE registration (Class IX/XI) and List of Candidates (Class X/XII)

**Report keys:** `cbse_registration_ix_xi`, `cbse_loc_x_xii` · **Formats:** XLSX, CSV · **Status:** `format unverified against official spec`

## Purpose

Preparation files for the CBSE Class IX/XI registration and the Class X/XII List of Candidates (LOC). They fill the candidate data items the CBSE circulars name from the student records and list every missing or invalid value on an **Export gaps** sheet, so the school can correct its records before it enters or uploads the data.

ProctiraERP does not submit anything to CBSE. The school enters or uploads the data on the CBSE registration/LOC portal (Pariksha Sangam) with its own login. The CBSE upload Excel file is only offered inside that login, so the columns here may not match it one to one: check them against the portal's file before uploading.

## Who may run it

Admin set (admin, principal, school admin). Accounts, HR, teachers, the examinations officer and portal users are refused. A school-bound user may run it only for their own schools.

## Filters

| Filter          | Required | Values                                                  |
| --------------- | -------- | ------------------------------------------------------- |
| School          | yes      | A school whose board is CBSE (or has no board recorded) |
| Academic period | yes      | The session the candidates are enrolled in              |
| Class level     | yes      | Registration: IX or XI. LOC: X or XII                   |

## Which students are candidates

Students ENROLLED in the chosen academic period at the chosen school, in a grade that reads as the class level. A grade reads as a level when its **code** contains the roman numeral IX, X, XI or XII as a whole word, or the number 9, 10, 11 or 12 not inside a longer number (`G9`, `Grade 10`, `Class XI-A`, `XII Science`). The grade **name** is used only when the code reads as no level. A text that names two levels (`9-10`) reads as none.

If no grade reads as the chosen level, the report is refused with the list of the tenant's grades. Students in any other grade (for example Class 8) are never exported. Transferred or withdrawn enrollments are not candidates.

## Sheets

| Sheet         | Content                                                                                                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Candidates`  | S.No, admission no, class/section, then the CBSE fields in this order: (LOC only) CBSE registration no; candidate's name as per admission register; mother's name; father's name; guardian's name; date of birth (DD/MM/YYYY); gender; category; CWSN/PwD type; minority; single girl child; APAAR ID; subject codes in order. |
| `Export gaps` | One row per candidate and missing required field or invalid value: student ID, admission no, field, problem (Missing/Invalid), detail and where to capture it. School-level rows (no student ID) for a missing board, CBSE affiliation number or CBSE school number.                                                           |
| `About`       | Format source (CBSE circular), URL, version, retrieved date, status label, the run preamble and notes.                                                                                                                                                                                                                         |

CSV gives the `Candidates` sheet only, followed by the label row `# format unverified against official spec`.

## Where each value comes from

| Field                           | Source                                                                                 | Required                                | Checked                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------- |
| CBSE registration no (LOC only) | student custom field `cbseRegistrationNo`                                              | no                                      |                                                                           |
| Candidate's name                | student first and last name                                                            | yes                                     |                                                                           |
| Mother's name                   | student custom field `motherName`                                                      | yes                                     |                                                                           |
| Father's name                   | student custom field `fatherName`                                                      | yes, unless the guardian's name is held |                                                                           |
| Guardian's name                 | student custom field `guardianName`                                                    | no                                      |                                                                           |
| Date of birth                   | student date of birth, printed DD/MM/YYYY                                              | yes                                     |                                                                           |
| Gender                          | student gender: male/m/boy → Male, female/f/girl → Female, transgender/t → Transgender | yes                                     | any other value is Invalid (exported as held)                             |
| Category                        | student custom field `category` (alias `socialCategory`)                               | yes                                     | General/Gen/1, SC/2, ST/3, OBC/4; anything else is Invalid                |
| CWSN / PwD type                 | student custom field `cwsn` (alias `disabilityType`)                                   | no                                      |                                                                           |
| Minority                        | student custom field `minority`                                                        | no                                      |                                                                           |
| Single girl child               | student custom field `singleGirlChild` (true/false or text)                            | no                                      |                                                                           |
| APAAR ID                        | student custom field `apaarId`                                                         | no (CBSE says optional)                 | must be 12 digits                                                         |
| Subject codes                   | student custom field `cbseSubjectCodes`: codes in order, comma-separated or a list     | yes                                     | each must be 3 digits (e.g. `041`); others are Invalid and still exported |
| Admission no                    | the admission number field, else custom field `admissionNo`                            | no                                      | not a CBSE field; for matching rows to the register                       |
| CBSE affiliation no, school no  | school custom fields `cbseAffiliationNo`, `cbseSchoolNo`                               | listed as gaps when missing             | shown in the About sheet                                                  |

Optional fields left blank are not recorded in ProctiraERP. Values are exported as held; nothing is dropped or guessed. Subject codes are not checked against the CBSE scheme of studies (no code list is shipped).

## Not exported

Aadhaar and national ID numbers, photographs, signatures, parents' annual income and the APAAR consent. CBSE collects these on its portal; enter them there.

## Custom fields to define

Student: `motherName`, `fatherName`, `guardianName`, `category`, `cwsn`, `minority`, `singleGirlChild`, `apaarId`, `cbseSubjectCodes`, and for LOC `cbseRegistrationNo`. School: `cbseAffiliationNo`, `cbseSchoolNo`. The statutory reports screen lists them on each CBSE card.

## Format sources

- Registration: CBSE notification on online registration of students of Class IX and XI, session 2026-27, https://www.cbse.gov.in/cbsenew/documents/Notification_Class_IX_XI_Registration_26_24122026.pdf (file dated 24-12-2026), downloaded 2026-12-29, SHA-256 `91ab1f98f44cc974b688a26b92ed79f2f868d1447e9e3e48d3cc7ca5b8a32015`. The data items were read from its text: full names of the candidate, mother and father/guardian as per the admission register (items 15 and 32), date of birth (item 33), subjects and codes (item 34 and Annexure-B), the CWSN category (item 9) and the optional APAAR ID (Annexure-B, step 6).
- LOC: CBSE notification CBSE/LOC/X-XII/2026-2027 dated 17-09-2026, https://www.cbse.gov.in/cbsenew/documents/LOC_2627_21092026.pdf, downloaded 2026-12-29, SHA-256 `da64427d4d41ec851520c16fedbe6b1a6fe6f23e30dd717a02d1f37633c10f04`, and the prior intimation of 10-09-2026 (LOC_Prior_Information_10092026.pdf). Both PDFs are scanned images with no text layer; the data items (full name as per the admission register, date of birth, gender, category, parents' names, subjects) were read from search-result text of those files, not checked field by field.
- Why it stays unverified: the upload Excel templates are offered only inside the school's CBSE login and were not obtained, so the column names and order are ProctiraERP's own.
- Status: `format unverified against official spec`.

## Known limits

- The class level comes from grade codes and names; a grade named in another way (for example "Senior 1") is not found. Rename the grade code (e.g. `G11`) to include the level.
- Subject codes are checked for the 3-digit pattern only, not against the CBSE subject list or the allowed combinations.
- The registration number is read from a custom field; ProctiraERP does not receive it from CBSE.
- One school and one class level per file.
