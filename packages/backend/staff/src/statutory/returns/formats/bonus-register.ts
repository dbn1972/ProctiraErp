/**
 * Bonus register for an accounting year (Payment of Bonus Act, 1965).
 *
 * The Payment of Bonus Rules, 1975 prescribe registers (Forms A, B and C); their layout was
 * not obtained. This register gives the per-employee figures from posted payroll runs.
 * Status: format unverified against official spec.
 */
import type { ReturnFormat } from '../format-source.js';

export const BONUS_REGISTER_FORMAT: ReturnFormat = {
  kind: 'bonus-register',
  formName: 'Bonus register',
  fields: [
    'Employee name',
    'Months posted',
    'Days worked',
    'Months counted (Basic + DA within the eligibility ceiling)',
    'Salary for bonus (Rs)',
    'Bonus rate (%)',
    'Bonus payable (Rs)',
    'Eligible',
    'Notes',
  ],
  source: {
    title:
      'Payment of Bonus Act, 1965 and Payment of Bonus Rules, 1975 (register Forms A, B, C; layout not obtained)',
    url: 'https://labour.gov.in/sites/default/files/the_payment_of_bonus_act_1965_0.pdf',
    version: 'Act as amended 2015; Rules 1975',
    retrievedOn: '2026-12-29',
    status: 'unverified',
    note: 'Only when the school switches bonus on and sets the rate and the calculation ceiling. Allocable surplus, set-on/set-off and the Rs 100 minimum are not computed.',
  },
};
