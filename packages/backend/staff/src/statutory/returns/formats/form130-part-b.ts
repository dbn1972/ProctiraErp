/**
 * Certificate of TDS on salary, Part B (salary and tax computation): Form 130 for tax year
 * 2026-27 onward (Income-tax Rules, 2026), Form 16 for 2025-26 and earlier.
 *
 * Source: Income-tax Rules, 2026 (G.S.R. 198(E), 20-03-2026) as summarised on
 * incometax.gov.in (search-result text, 2026-12-28). The prescribed Part B layout was not
 * obtained; this is a statement of the figures Part B needs. Part A comes from TRACES.
 * Status: format unverified against official spec.
 */
import type { ReturnFormat } from '../format-source.js';

export const FORM130_PART_B_FORMAT: ReturnFormat = {
  kind: 'form-130-part-b',
  formName: 'Form 130 / Form 16 Part B',
  fields: [
    'Gross salary, this employer',
    'Income from previous employers',
    'Standard deduction',
    'Professional tax',
    'Deductions: 80C (incl. employee EPF), 80D, HRA exemption, other',
    'Total taxable income',
    'Tax on total income, rebate u/s 87A, cess',
    'Tax payable',
    'TDS deducted by this employer and by previous employers',
  ],
  source: {
    title:
      'Income-tax Rules, 2026: Form 130 (certificate of TDS on salary; Form 16 under the 1961 Act), Part B',
    url: 'https://www.incometax.gov.in/iec/foportal/help/e-filing-tds-compliance',
    version: 'Income-tax Rules, 2026 (G.S.R. 198(E)); Part B layout not obtained',
    retrievedOn: '2026-12-29',
    status: 'unverified',
    note: 'Figures from posted payroll runs and the tax declaration. Part A must be downloaded from TRACES. Surcharge, perquisites and other income are not computed.',
  },
};
