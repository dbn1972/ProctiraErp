import type { FormatSource } from '../format-source.js';

/**
 * National Scholarship Portal (NSP) institute verification list (statutory
 * PR-C8, brief item 8).
 *
 * PIB release PRID 2038714 (https://pib.gov.in/PressReleaseIframePage.aspx?PRID=2038714,
 * read through search-result text on 2026-12-29) states that the first level of
 * verification of NSP applications is done by the Institute Nodal Officer (INO),
 * and the second level by the scheme nodal officer at district or State level.
 * The INO verifies each application on scholarships.gov.in with the
 * institute's own login; the NSP institute FAQs
 * (https://scholarships.gov.in/public/FAQ/InstituteFAQ_2311_revised.pdf) were
 * not read.
 *
 * NSP publishes no import or export file for institute verification that was
 * obtained, so this is a working list for the INO and stays "format unverified
 * against official spec".
 */
export const NSP_VERIFICATION_FORMAT: FormatSource = {
  title: 'National Scholarship Portal: institute (INO) first-level verification of applications',
  url: 'https://pib.gov.in/PressReleaseIframePage.aspx?PRID=2038714',
  version: 'PIB release PRID 2038714 (search-result text only)',
  retrievedOn: '2026-12-29',
  status: 'unverified',
  note:
    'Working list for the Institute Nodal Officer, who verifies each application on scholarships.gov.in. ' +
    'No NSP file layout was obtained.',
};
