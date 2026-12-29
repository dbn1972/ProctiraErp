/**
 * Gratuity provision register (a liability estimate, not a filing).
 *
 * No official format is prescribed for a provision register. The rule values come from
 * rules/gratuity.json (Payment of Gratuity Act, 1972 and Code on Social Security, 2020).
 * This is a simple liability estimate, not an actuarial valuation (AS 15 / Ind AS 19).
 */
import type { ReturnFormat } from '../format-source.js';

export const GRATUITY_PROVISION_FORMAT: ReturnFormat = {
  kind: 'gratuity-provision',
  formName: 'Gratuity provision register',
  fields: [
    'Employee name',
    'Service from',
    'Contract type',
    'Service (years, months, days)',
    'Years counted',
    'Eligible on the date',
    'Monthly Basic + DA (Rs)',
    'Accrued gratuity (Rs)',
    'Payable if separated on the date (Rs)',
    'Notes',
  ],
  source: {
    title:
      'No prescribed format (internal provision register); rules from the Payment of Gratuity Act, 1972 and the Code on Social Security, 2020',
    url: 'https://labour.gov.in/sites/default/files/the_payment_of_gratuity_act_1972.pdf',
    version: 'rules/gratuity.json',
    retrievedOn: '2026-12-29',
    status: 'no-official-format',
    note: 'Simple liability estimate, not an actuarial valuation. Service is counted from the earliest contract start; breaks in service are not detected.',
  },
};
