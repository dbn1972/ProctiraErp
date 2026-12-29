# Monthly attendance register

**Report key:** `attendance_register_monthly` · **Formats:** PDF, XLSX, CSV · **Status:** `format unverified against official spec`

## Purpose

A class register for one month: one row per student, one column per day, with totals, for inspection and the school's own records.

## Who may run it

Admin set (admin, principal, school admin). See [README](README.md#who-may-run-them).

## Filters

| Filter | Required | Format    |
| ------ | -------- | --------- |
| Class  | yes      | class id  |
| Month  | yes      | `YYYY-MM` |

## What it shows

- Header: school name and UDISE code, class, month, number of working days, number of holiday or break days.
- Rows: every student on the class roll at any time in the month (enrolled, or left during or after the month), plus any student with a day-level mark in the class that month. Rows are ordered by roll number, then name.
- Columns: S.No, admission number, roll number, student name, one column per day, Present, Absent, Excused, Days marked, Attendance %.
- Marks: P present, A absent, L late, E excused, ED early departure, H holiday or break, blank not marked.
- Footer: legend, the number of student-days that had only period-wise marks, and signature lines for the class teacher and the principal.

No date of birth, national id or contact detail is printed.

## Rules (decision j)

- Only day-level marks are used (marks with no period and no subject). Period-wise marks are counted in the footer, not merged into the grid.
- Holidays and breaks from the academic calendar (tenant-wide, or for this school) show H and are not counted, even if a mark exists.
- Present = PRESENT + LATE + 0.5 × EARLY_DEPARTURE. Attendance % = present ÷ days marked for the student, to one decimal (the `db/sql/042` rule). EXCUSED counts as a marked day but neither present nor absent.
- Working days = days that are not holidays and have at least one day-level mark in the class.

## Outputs

- PDF: header, the grid (landscape when needed), footer, and the format label on the last line.
- XLSX: the `Register` sheet (numbers as number cells), then an `About` sheet with the format source and label.
- CSV: the register grid, then a last row `# format unverified against official spec` after the data.

## Format source

No national layout exists. The UDISE+ DCF 2025-26 (question 1.58.15) only asks whether attendance is kept in an attendance register, electronically or biometrically. State register layouts were not obtained because the owner named no state.

- Source: UDISE+ Data Capture Format AY 2025-26, https://www.edudel.nic.in/upload/upload_2025_26/437_46_dt_13052025/AnnexureA.pdf (circular dated 13-05-2025), retrieved 2026-12-28.
- Status: `format unverified against official spec`.

## Known limits

- A student moved between classes mid-month appears in both registers for the days marked in each.
- Sundays are not treated as holidays unless the academic calendar says so.
