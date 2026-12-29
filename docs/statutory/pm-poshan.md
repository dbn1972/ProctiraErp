# PM POSHAN daily and monthly counts

**Report key:** `pm_poshan_meal_counts` · **Formats:** XLSX, CSV (daily sheet, then a `# format unverified against official spec` row after the data), PDF · **Status:** `format unverified against official spec`

## Purpose

Counts of students present on each school day in the classes the school marks as eligible for PM POSHAN (mid-day meal), with a monthly summary and the enrolment and school-day figures the PM POSHAN monthly data capture format asks for. **These are students present, not meals served.**

## Who may run it

Admin set (admin, principal, school admin).

## Setting it up

Set the institution custom field `pmPoshanEligibleGradeCodes` to the grade codes of the eligible classes (a list, or a comma-separated string), for example `["LKG", "1", "2", "3", "4", "5", "6", "7", "8"]`. Until it is set the report refuses with "PM POSHAN eligible classes not configured for this institution", and no run is recorded.

The scheme covers Balvatika and Classes I-VIII in Government and Government-Aided schools. The report does not decide whether the school is covered; it uses the classes the school configures and notes any configured class outside I-VIII and Balvatika.

## Filters

| Filter | Required | Format    |
| ------ | -------- | --------- |
| School | yes      | id        |
| Month  | yes      | `YYYY-MM` |

## Rules (decision i)

- Eligible classes: the school's classes whose grade code is configured, in an academic period that overlaps the month.
- School day: a date in the month that is not a holiday or break in the academic calendar and has at least one day-level mark in an eligible class.
- Present = PRESENT + LATE + EARLY_DEPARTURE (a child who came counts once). EXCUSED and ABSENT are not present.
- Enrolled on a date: students on the class roll that day. Enrolment during the month: students on the roll at any time in the month.
- Stage (MDCF): pre-primary names are Bal Vatika whatever their number (Balvatika 1-3, Bal Vatika-3, KG1/KG2, LKG/UKG, Nursery, Pre-Primary I/II, codes BV1-BV3). Otherwise grades numbered 1-5 (or I-V) are Primary, 6-8 (VI-VIII) Upper Primary, other numbers outside scheme coverage, and unnumbered grades Bal Vatika.

## Sheets

| Sheet            | Content                                                                                                                                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Daily`          | Date × eligible class: stage, enrolled, present, marked.                                                                                                                                                                                                   |
| `Monthly`        | Per class: stage, enrolment during the month, school days, days marked, student-days present, average present per school day.                                                                                                                              |
| `MDCF section 2` | Per stage (Bal Vatika, Primary, Upper Primary): enrolment during the month, number of school days, student-days present. "Actual number of days Mid Day Meal served" and "Total meals served" say `not held`: the school enters them on the PM POSHAN MIS. |
| `About`          | Format source and label.                                                                                                                                                                                                                                   |

## Format source

- Document: PM POSHAN School Monthly Data Capture Format (MDCF), 2 pages, https://pmposhan-mis.education.gov.in/mdm_production/StaticPages/MonthlyDataEntry.pdf, downloaded 2026-12-28, SHA-256 `c44ec3d5f39aea2d083a5e8c9d41a7f43fc47b5a4e0ec224828c0c9bce1633cd`. The PDF has no version or date.
- What was checked: section 2 "Meals Availed Status" items (enrolment during the month, number of school days, actual days meal served, total meals served) by stage.
- Scheme coverage: PM POSHAN guidelines, https://www.dsel-education.gov.in/static/uploads/2025/09/5a724e80565a763726bd103004d1897e.pdf (read from search snippets during planning).
- Why it stays unverified: the MDCF is a capture form for data entered on the MIS, not an upload file.
- Status: `format unverified against official spec`.

## Known limits

- Meals served, cooking cost, food grains, cook-cum-helper and health sections of the MDCF are not held.
- A class without marks on a school day shows 0 present and 0 marked, so a missed register is visible.
