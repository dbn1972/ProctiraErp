# Tuition fee certificate

**Report key:** `tuition_fee_certificate` · **Formats:** PDF (one certificate per student per page), CSV and XLSX (register) · **Status:** `no official format prescribed`, `needs CA verification`

## Purpose

A certificate of the tuition fees a parent paid in a financial year, which parents use to claim the income-tax deduction for children's tuition fees (s.80C of the Income-tax Act, 1961 for financial year 2025-26 and earlier; s.123 of the Income-tax Act, 2025 from tax year 2026-27, per secondary sources that need CA verification).

## Who may run it

Admin set, accountant, bursar and finance officer.

## Filters

| Filter                   | Required     | Format                                          |
| ------------------------ | ------------ | ----------------------------------------------- |
| Financial year           | yes          | `YYYY-YY`, e.g. `2026-27` (1 April to 31 March) |
| School, class or student | at least one | id; combined filters narrow the list            |

The accounts office (accountant, bursar, finance officer) has no school list on the screen and types a class or student ID. The certificate still names the school from the student's enrollment.

An accountant or principal assigned to particular schools gets "not found" for another school, a class of another school, or a student with no enrollment in their schools (see [School scope](README.md#school-scope-multi-school-groups)).

## Rules (decision h)

- The financial year is decided by the payment's date in the school's time zone (Asia/Kolkata for an Indian school). A payment at 23:30 IST on 31 March belongs to the earlier year.
- A fee-structure component counts as tuition when its name contains "tuition" (any case).
- For an invoice raised from a fee structure: tuition share = (succeeded payments in the year − posted refunds in the year) × Σ tuition component amounts ÷ structure amount (at most 1).
- An invoice raised without a structure counts in full only when its title contains the word "tuition".
- The student's total is rounded to the rupee once. A negative total prints 0.
- A student appears when they have at least one succeeded payment in the year on an invoice that carries tuition.

- School and class: taken from the student's enrollment that overlaps the financial year (in the chosen school first, else the latest). Without a school filter, each certificate names the school of that enrollment with its UDISE code, so a run by class or student ID still names the school.

## Outputs

- PDF: one page per student with the school, student, admission number, class, financial year, amount, receipts counted and components counted, the statement that only the tuition component is counted, `needs CA verification`, and a signature line.
- CSV / XLSX register: Student ID, student name, admission number, class, school, financial year, tuition paid (Rs), receipts counted, components counted. The CSV ends with the rows `# no official format prescribed` and `# needs CA verification` after the data; the XLSX adds an `About` sheet with the same labels.

## Format source

- No official certificate format is prescribed.
- The s.123 (Income-tax Act, 2025) reference comes from secondary sources (for example policybazaar.com, "Section 123 Income Tax Act 2025", retrieved 2026-12-28), not from the Act itself.
- Status: `no official format prescribed`; `needs CA verification`.

## Known limits

- Tuition is recognised by component name. A school that names its tuition component differently (for example "Academic fee") must rename it or the certificate shows nothing.
- Concessions and scholarships reduce the invoice, so they reduce the certificate only through the payments actually made.
- The certificate does not check the two-children limit or who claims the deduction; that is the parent's and the CA's responsibility.
- A student who changed school within the group during the year gets one certificate naming one school, and the amount includes tuition paid to both schools. Splitting the certificate by the school that raised each invoice is a follow-up.
