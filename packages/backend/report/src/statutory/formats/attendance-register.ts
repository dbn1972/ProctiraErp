import type { FormatSource } from '../format-source.js';

/**
 * No national layout exists for a school's monthly student attendance register.
 * The UDISE+ DCF 2025-26 (question 1.58.15) only asks whether attendance is
 * captured in an attendance register, electronically or biometrically, and
 * state rules and the CBSE affiliation bye-laws require the register to be kept
 * without prescribing a file layout. The register here is a student × day grid
 * with totals; a state-specific layout was not obtained (the owner named no state).
 */
export const ATTENDANCE_REGISTER_FORMAT: FormatSource = {
  title: 'No national format; UDISE+ DCF 2025-26 question 1.58.15 names the attendance register',
  url: 'https://www.edudel.nic.in/upload/upload_2025_26/437_46_dt_13052025/AnnexureA.pdf',
  version: 'AY 2025-26 (circular dated 13-05-2025)',
  retrievedOn: '2026-12-28',
  status: 'unverified',
  note:
    'Student × day grid with totals. State register layouts were not obtained (no state named); ' +
    'day-level marks only (period-wise marks are not merged).',
};
