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

## Rules (decision h)

- The financial year is decided by the payment's date in the school's time zone (Asia/Kolkata for an Indian school). A payment at 23:30 IST on 31 March belongs to the earlier year.
- A fee-structure component counts as tuition when its name contains "tuition" (any case).
- For an invoice raised from a fee structure: tuition share = (succeeded payments in the year − posted refunds in the year) × Σ tuition component amounts ÷ structure amount (at most 1).
- An invoice raised without a structure counts in full only when its title contains the word "tuition".
- The student's total is rounded to the rupee once. A negative total prints 0.
- A student appears when they have at least one succeeded payment in the year on an invoice that carries tuition.

## Outputs

- PDF: one page per student with the school, student, admission number, class, financial year, amount, receipts counted and components counted, the statement that only the tuition component is counted, `needs CA verification`, and a signature line.
- CSV / XLSX register: Student ID, student name, admission number, class, financial year, tuition paid (Rs), receipts counted, components counted. The XLSX adds an `About` sheet.

## Format source

- No official certificate format is prescribed.
- The s.123 (Income-tax Act, 2025) reference comes from secondary sources (for example policybazaar.com, "Section 123 Income Tax Act 2025", retrieved 2026-12-28), not from the Act itself.
- Status: `no official format prescribed`; `needs CA verification`.

## Known limits

- Tuition is recognised by component name. A school that names its tuition component differently (for example "Academic fee") must rename it or the certificate shows nothing.
- Concessions and scholarships reduce the invoice, so they reduce the certificate only through the payments actually made.
- The certificate does not check the two-children limit or who claims the deduction; that is the parent's and the CA's responsibility.
