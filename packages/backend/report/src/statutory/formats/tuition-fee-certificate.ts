import type { FormatSource } from '../format-source.js';

/**
 * No official format is prescribed for a school's tuition fee certificate. The
 * deduction is s.80C(2)(xvii) of the Income-tax Act, 1961 for financial year
 * 2025-26 and earlier. From 1 April 2026 secondary sources (for example
 * policybazaar.com "Section 123 Income Tax Act 2025", retrieved 2026-12-28)
 * place it in s.123 and Schedule XV of the Income-tax Act, 2025; that mapping
 * was not read from the Act itself and needs CA verification.
 */
export const TUITION_FEE_CERTIFICATE_FORMAT: FormatSource = {
  title: 'No official certificate format (Income-tax Act, 1961 s.80C; Income-tax Act, 2025 s.123)',
  url: null,
  version: 'n/a',
  retrievedOn: '2026-12-28',
  status: 'no-official-format',
  note:
    'Tuition component only, by fee component name. The s.123 (Income-tax Act, 2025) reference is from ' +
    'secondary sources. Needs CA verification before it is issued to parents.',
};
