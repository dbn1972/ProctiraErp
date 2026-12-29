# Statutory reports and payroll statutory engine

Every statutory output in ProctiraErp needs verification before use: money outputs need CA verification, and formats whose official specification could not be obtained are labelled "format unverified against official spec". Nothing here claims compliance.

| Item                                                                           | Document                                                   | Status                                                                                                                                    |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Payroll statutory engine (EPF, ESI, Professional Tax deduction, TDS on salary) | [payroll-statutory-engine.md](payroll-statutory-engine.md) | Built; needs CA verification. Professional Tax has no built-in rates (per-school, per-state table). The state PT return is an owner item. |
| EPF ECR monthly member file                                                    | [epf-ecr.md](epf-ecr.md)                                   | Built from posted runs; format unverified against official spec; needs CA verification.                                                   |
| ESI monthly contribution                                                       | [esi-contribution.md](esi-contribution.md)                 | Built from posted runs; format unverified against official spec; needs CA verification.                                                   |
| TDS on salary: Form 138 / 24Q quarterly data, Form 130 / 16 Part B             | [tds-form138-form130.md](tds-form138-form130.md)           | Built from posted runs (RPU data, not an FVU file; Part A from TRACES); format unverified against official spec; needs CA verification.   |
| Gratuity provision and bonus register                                          | [gratuity-bonus.md](gratuity-bonus.md)                     | Built; gratuity is a liability estimate, not an actuarial valuation; bonus only when the school switches it on; needs CA verification.    |

The payroll returns are on the **Payroll statutory returns** page (`/payroll-returns`) for HR officers, staff admins, accountants, bursars, finance officers and school admins. Upload or file them with the school's own EPFO, ESIC and TRACES logins.
