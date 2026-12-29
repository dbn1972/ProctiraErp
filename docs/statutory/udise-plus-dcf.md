# UDISE+ DCF workbook

**Report key:** `udise_plus_dcf` · **Format:** XLSX only · **Status:** `format unverified against official spec`

## Purpose

A preparation workbook for the school's annual UDISE+ entry. It fills only the Data Capture Format (DCF) fields ProctiraERP holds and lists every other field on an **Export gaps** sheet, so the school knows what it must still enter on the UDISE+ portal.

## Who may run it

Admin set (admin, principal, school admin).

## Filters

| Filter          | Required |
| --------------- | -------- |
| School          | yes      |
| Academic period | yes      |

## Sheets

| Sheet                   | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1A School profile`     | DCF ref, field, value, source: UDISE code (the institution code, or custom field `udise`), 1.1 school name in capitals, 1.2 district, 1.3 block, 1.4 location type, 1.5 address, 1.6 pin code, 1.9 latitude/longitude, 1.10 phone and email, 1.11(b) head of school, 1.12 management (system values, to be mapped to the DCF management code), 1.17(a) lowest and highest class (from enrolled grades), 1.18 type of school, 1.19 affiliation board and number, 1.22 academic session, 1.23 year of establishment, 1.25 medium, 1.34 shift. Only fields with a value appear here. |
| `2 Facilities`          | Section 2 fields from the institution custom field `udiseFacilities.<key>`, plus any other key under `udiseFacilities`.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `3.1 Staff in position` | Teaching and non-teaching staff with an active assignment to the school, by gender (staff custom field `gender`). Teaching vs non-teaching follows the position (teacher, faculty, lecturer, PGT, TGT, PRT, NTT …).                                                                                                                                                                                                                                                                                                                                                               |
| `3.3 Teaching staff`    | Per teacher: name in capitals (3.3.1), gender (3.3.2), date of birth DD/MM/YYYY (3.3.3), position, highest qualification (3.3.6). No identity number, Aadhaar, phone or email.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `4 Enrolment summary`   | Students ENROLLED in the period, by class × social category (General, SC, ST, OBC, Not recorded; student custom field `category`) with Boys, Girls, Transgender, Gender not recorded, CWSN and Total columns.                                                                                                                                                                                                                                                                                                                                                                     |
| `Export gaps`           | One row per DCF field not filled: section, DCF ref, field, reason, and where to capture it (the custom-field key or form). Includes every missing 1A key, every missing facility key, students or staff whose gender or category is not recorded, and the sections ProctiraERP does not hold: 1B safety, 1C receipts and expenditure, 1D vocational education, student-wise Section 4 (entered in the UDISE+ Student Module), repeaters, Section 5, and Aadhaar fields (never exported).                                                                                          |
| `About`                 | The format source, version, retrieved date, status label and notes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Facility keys (`udiseFacilities.<key>`)

`buildingStatus` (2.1), `buildingType` (2.2), `classrooms` (2.3a), `boundaryWall` (2.4), `electricity` (2.5a), `toilets` (2.7), `handWashing` (2.8), `drinkingWater` (2.9a), `rainWaterHarvesting` (2.10), `library` (2.11a), `landArea` (2.12a), `playground` (2.13), `ramp` (2.15), `specialEducator` (2.16), `kitchenGarden` (2.17a), `computers` (2.24).

## Mapping rules

- Gender: male/m/boy → Boys; female/f/girl → Girls; transgender/t → Transgender; anything else (including blank or "other") → Not recorded.
- Social category: General/Gen/1, SC/2, ST/3, OBC/4 (any case); anything else → Not recorded.
- CWSN: counted when the `cwsn` value is yes/true/1 or names an impairment; no/false/0/none are not counted.

## Format source

- Document: UDISE+ Data Capture Format for Academic Year 2025-26, Department of School Education and Literacy, Ministry of Education, as circulated by the Directorate of Education, Delhi (circular dated 13-05-2025, Annexure A, 33 pages).
- URL: https://www.edudel.nic.in/upload/upload_2025_26/437_46_dt_13052025/AnnexureA.pdf, downloaded 2026-12-28, SHA-256 `081e8f3ef27f3761dcc0147e5a19381d7618e6c69260ad4ef5942f44b94bda82`.
- What was checked: the section list and the question numbers cited above were read from that PDF.
- Why it stays unverified: the DCF is a capture form for data entered on the UDISE+ portal; it defines no upload file, so the workbook layout is ProctiraERP's own. The DCF 2026-27 was not obtained.
- Status: `format unverified against official spec`.

## Known limits

- Staff are counted from active staff assignments to the school; staff with no assignment are not counted.
- The regular vs non-regular teaching split (3.1 a/b) is not held.
- Enrolment is a count summary; the student-wise Section 4 is not exported.
