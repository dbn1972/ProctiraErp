import type { FormatSource } from '../format-source.js';

/**
 * UDISE+ Data Capture Format (DCF) for Academic Year 2025-26, Department of
 * School Education and Literacy, Ministry of Education, as circulated by the
 * Directorate of Education, Delhi on 13-05-2025 (Annexure A, 33 pages).
 * Downloaded 2026-12-28; SHA-256 of the PDF
 * 081e8f3ef27f3761dcc0147e5a19381d7618e6c69260ad4ef5942f44b94bda82.
 *
 * The section list (1A, 1B, 1C, 1D, 2, 3, 4, 5) and the question numbers cited
 * in the workbook were read from that PDF's text. The DCF is a paper capture
 * form for data entered on the UDISE+ portal; it defines no upload file, so the
 * workbook layout is ours and stays "format unverified against official spec".
 * The DCF 2026-27 was not obtained.
 */
export const UDISE_PLUS_DCF_FORMAT: FormatSource = {
  title: 'UDISE+ Data Capture Format for Academic Year 2025-26 (MoE DoSEL), Annexure A',
  url: 'https://www.edudel.nic.in/upload/upload_2025_26/437_46_dt_13052025/AnnexureA.pdf',
  version: 'AY 2025-26 (circular dated 13-05-2025)',
  retrievedOn: '2026-12-28',
  status: 'unverified',
  note:
    'Section and question numbers follow the DCF 2025-26 PDF. UDISE+ data is entered on the UDISE+ portal; ' +
    'the DCF defines no upload file, so this workbook is a preparation aid. The DCF 2026-27 was not obtained.',
};
