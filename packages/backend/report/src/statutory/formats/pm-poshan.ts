import type { FormatSource } from '../format-source.js';

/**
 * PM POSHAN School Monthly Data Capture Format (MDCF), 2 pages, from the PM
 * POSHAN MIS. Downloaded 2026-12-28; SHA-256 of the PDF
 * c44ec3d5f39aea2d083a5e8c9d41a7f43fc47b5a4e0ec224828c0c9bce1633cd. The PDF
 * carries no version or date.
 *
 * Section 2 "Meals Availed Status" asks, per stage (Bal Vatika, Primary, Upper
 * Primary): enrolment during the month, number of school days, actual number of
 * days the meal was served and total meals served. This report fills enrolment
 * and school days and gives student-days present; it holds no meal data, so the
 * two meal rows are left for the school. The MDCF is a capture form for data
 * entered on the MIS, not an upload file, so the layout stays "format
 * unverified against official spec".
 *
 * Scheme coverage (Balvatika and Classes I-VIII in Government and
 * Government-Aided schools) is from search snippets of the PM POSHAN
 * guidelines, https://www.dsel-education.gov.in/static/uploads/2025/09/5a724e80565a763726bd103004d1897e.pdf
 * (planning, 2026-12-28); eligible classes are configured per institution.
 */
export const PM_POSHAN_FORMAT: FormatSource = {
  title: 'PM POSHAN School Monthly Data Capture Format (MDCF), section 2 "Meals Availed Status"',
  url: 'https://pmposhan-mis.education.gov.in/mdm_production/StaticPages/MonthlyDataEntry.pdf',
  version: 'undated (no version printed); SHA-256 c44ec3d5…1633cd',
  retrievedOn: '2026-12-28',
  status: 'unverified',
  note:
    'Fills MDCF section 2 enrolment and school days by stage and counts students present. ' +
    'Students present are not meals served; the meal rows are left for the school.',
};
