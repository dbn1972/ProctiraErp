import type { FormatSource } from '../format-source.js';

/**
 * APAAR ID data template (statutory PR-C8, brief item 8).
 *
 * Source: APAAR FAQs, https://apaar.education.gov.in/faqs, fetched 2026-12-29
 * (the page prints no version or date). It states that the APAAR ID is a
 * 12-digit code, that the school verifies demographic details and obtains
 * parental consent for a minor, that the PEN is mandatory, and that these
 * student details are mandatory for APAAR ID creation: PEN, student name, date
 * of birth, gender, mobile number, mother's name, father's name, name as per
 * Aadhaar and Aadhaar number. APAAR IDs are generated in the UDISE+ portal's
 * APAAR module.
 *
 * No upload file layout was published there, so the column order is ours and
 * the output stays "format unverified against official spec". Aadhaar number,
 * name as per Aadhaar and mobile number are header-only columns: ProctiraERP
 * does not store Aadhaar (decision t) and does not export contact numbers; the
 * school enters them on the UDISE+ portal.
 */
export const APAAR_TEMPLATE_FORMAT: FormatSource = {
  title: 'APAAR FAQs: prerequisites and mandatory student details for APAAR ID creation',
  url: 'https://apaar.education.gov.in/faqs',
  version: 'web page, undated (no version printed)',
  retrievedOn: '2026-12-29',
  status: 'unverified',
  note:
    'Columns follow the FAQ list of mandatory details; no official upload layout was found. ' +
    'Aadhaar number, name as per Aadhaar and mobile number are left blank for the school to enter on the UDISE+ portal.',
};
