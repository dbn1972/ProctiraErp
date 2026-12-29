/**
 * EPF Electronic Challan cum Return (ECR) member file: one plain-text line per member,
 * fields separated by `#~#`, no header line.
 *
 * Source: EPFO, "Integrated Challan cum Return" file structure for employers,
 * https://www.epfindia.gov.in/site_docs/PDFs/OnlineECR_PDFs/ECR_ForEmployers_FileStructure---2.pdf
 * (search-result text only on 2026-12-28 and 2026-12-29: plain text, one line per member,
 * `#~#` separator; the PDF itself redirects to epfo.gov.in and returns 404). The 11-field
 * order of the monthly ECR 2.0 file is from secondary sources only (accountant-ai.com
 * "PF ECR File Format in Excel", 19-11-2026; engagehrms, 11-11-2026).
 * Status: format unverified against official spec.
 */
import type { ReturnFormat } from '../format-source.js';

export const EPF_ECR_SEPARATOR = '#~#';

export const EPF_ECR_FORMAT: ReturnFormat = {
  kind: 'epf-ecr',
  formName: 'EPF ECR (monthly member file)',
  fields: [
    'UAN',
    'Member name',
    'Gross wages',
    'EPF wages',
    'EPS wages',
    'EDLI wages',
    'EPF contribution (employee)',
    'EPS contribution',
    'EPF-EPS difference (employer)',
    'NCP days',
    'Refund of advances',
  ],
  source: {
    title:
      'EPFO Integrated Challan cum Return (ECR) file structure for employers; ECR 2.0 monthly file (11 fields)',
    url: 'https://www.epfindia.gov.in/site_docs/PDFs/OnlineECR_PDFs/ECR_ForEmployers_FileStructure---2.pdf',
    version: 'ECR 2.0 monthly member file (version not stated in the text obtained)',
    retrievedOn: '2026-12-29',
    status: 'unverified',
    note: 'Separator and one line per member from the EPFO document text in search results; field order from secondary sources (accountant-ai.com 19-11-2026, engagehrms 11-11-2026). The EPFO PDF could not be downloaded (epfindia.gov.in redirects to epfo.gov.in, 404). Amounts are whole rupees. Upload with your own EPFO employer login.',
  },
};
