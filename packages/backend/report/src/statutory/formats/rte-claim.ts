import type { FormatSource } from '../format-source.js';

/**
 * RTE section 12(1)(c) reimbursement claim sheet (statutory PR-C8, brief item 8).
 *
 * Section 12(2) of the Right of Children to Free and Compulsory Education Act,
 * 2009 reimburses a school for the children it admits under section 12(1)(c)
 * up to the per-child expenditure of the State or the amount actually charged,
 * whichever is less. The Ministry of Education's Lok Sabha answer AU2435
 * (https://sansad.in/getFile/annex/259/AU2435.pdf, read through search-result
 * text on 2026-12-29) states the same rule and that each State notifies its
 * per-child cost norm.
 *
 * Claim formats are prescribed per State on the State RTE portals. No State was
 * named by the owner and no State form was obtained, so the layout stays
 * "format unverified against official spec". The per-child amount is the
 * institution's configured `rteReimbursementPerChildCents` (from the State
 * notification); the "whichever is less" limit and any pro-rating are not
 * applied.
 */
export const RTE_CLAIM_FORMAT: FormatSource = {
  title: 'RTE Act, 2009 s.12(1)(c) and s.12(2) reimbursement (claim formats are State-specific)',
  url: 'https://sansad.in/getFile/annex/259/AU2435.pdf',
  version: 'Lok Sabha unstarred question AU2435 (search-result text only); RTE Act, 2009 s.12(2)',
  retrievedOn: '2026-12-29',
  status: 'unverified',
  note:
    'No State claim form was obtained. The claim amount is the configured per-child amount; ' +
    'the s.12(2) "whichever is less" limit and State pro-rating rules are not applied.',
};
