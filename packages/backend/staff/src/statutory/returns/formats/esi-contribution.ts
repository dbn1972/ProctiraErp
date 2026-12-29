/**
 * ESIC monthly contribution upload sheet (one row per insured person).
 *
 * Source: no official template was obtained. ESIC's contribution rules
 * (https://esic.gov.in/contribution, fetched 2026-12-28) give rates and periods only. The
 * column list (IP Number, IP Name, No of Days, Total Monthly Wages, Reason Code for zero
 * days, Last Working Day) is from secondary descriptions of the ESIC portal's monthly
 * contribution template. Status: format unverified against official spec.
 */
import type { ReturnFormat } from '../format-source.js';

export const ESI_CONTRIBUTION_FORMAT: ReturnFormat = {
  kind: 'esi-contribution',
  formName: 'ESI monthly contribution',
  fields: [
    'IP Number',
    'IP Name',
    'No of Days for which wages paid/payable during the month',
    'Total Monthly Wages',
    'Reason Code for Zero workings days',
    'Last Working Day',
  ],
  source: {
    title:
      'ESIC employer portal monthly contribution upload template (column list from secondary sources)',
    url: 'https://esic.gov.in/contribution',
    version: 'not obtained (template is inside the employer portal)',
    retrievedOn: '2026-12-29',
    status: 'unverified',
    note: 'No official template was obtained. The reason code for zero days and for leaving is not held by Proctira: it is left blank and listed in the summary gaps. Last working day is the offboarding date when it falls in the month (DD/MM/YYYY). Upload with your own ESIC employer login.',
  },
};
