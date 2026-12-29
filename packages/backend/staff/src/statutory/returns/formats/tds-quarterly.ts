/**
 * TDS on salary, quarterly statement data: Form 138 (tax year 2026-27 onward, Income-tax
 * Act, 2025, s.392) or Form 24Q (2025-26 and earlier, Income-tax Act, 1961, s.192).
 *
 * Sources: Income-tax Rules, 2026 (G.S.R. 198(E), 20-03-2026) and the incometax.gov.in
 * TDS pages (search-result text, 2026-12-28): Form 24Q becomes Form 138 and Form 16 becomes
 * Form 130 from 01-04-2026; the file layout of the Return Preparation Utility / FVU was not
 * obtained. This is data for the RPU, not an FVU file. Status: format unverified against
 * official spec.
 */
import type { ReturnFormat } from '../format-source.js';

export const TDS_DEDUCTEE_FIELDS = [
  'PAN',
  'Employee name',
  'Month',
  'Amount paid or credited (Rs)',
  'TDS (Rs)',
  'Date of payment or credit',
  'Tax regime',
] as const;

export const TDS_SALARY_DETAIL_FIELDS = [
  'PAN',
  'Employee name',
  'Tax regime',
  'Months posted',
  'Gross salary, this employer (Rs)',
  'Previous employer income (Rs)',
  'Standard deduction (Rs)',
  'Professional tax (Rs)',
  '80C incl. employee EPF (Rs)',
  '80D (Rs)',
  'HRA exemption (Rs)',
  'Other deductions (Rs)',
  'Taxable income (Rs)',
  'Tax on income (Rs)',
  'Rebate u/s 87A (Rs)',
  'Health and education cess (Rs)',
  'Tax payable (Rs)',
  'TDS, this employer (Rs)',
  'TDS, previous employer (Rs)',
  'Notes',
] as const;

export const TDS_QUARTERLY_FORMAT: ReturnFormat = {
  kind: 'tds-quarterly',
  formName: 'Form 138 / Form 24Q quarterly data',
  fields: TDS_DEDUCTEE_FIELDS,
  source: {
    title:
      'Income-tax Rules, 2026 (G.S.R. 198(E), 20-03-2026): Form 138 quarterly statement of TDS on salary (s.392); Form 24Q under the 1961 Act for earlier years',
    url: 'https://www.incometax.gov.in/iec/foportal/help/e-filing-tds-compliance',
    version: 'Income-tax Rules, 2026; RPU/FVU layout not obtained',
    retrievedOn: '2026-12-29',
    status: 'unverified',
    note: 'Deductee rows and Q4 salary details for keying into the Return Preparation Utility; not an FVU file. Challan details are not held. Deductor TAN and name come from statutory settings. File with your own TRACES/e-filing login.',
  },
};
