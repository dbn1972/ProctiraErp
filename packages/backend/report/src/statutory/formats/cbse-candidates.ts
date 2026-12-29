import { CBSE_CANDIDATE_SPECS, type BoardCandidateSpec } from '@proctira/backend-gradebook';

import type { FormatSource } from '../format-source.js';

/**
 * CBSE Class IX/XI registration and Class X/XII List of Candidates (LOC).
 * The field list and the sources live in the CBSE board pack
 * (packages/backend/gradebook/src/board-pack-registry.ts, CBSE_CANDIDATE_SPECS):
 *
 * - Registration: CBSE notification for online registration of Class IX/XI
 *   students, session 2026-27 (file dated 24-12-2026), downloaded 2026-12-29,
 *   SHA-256 91ab1f98f44cc974b688a26b92ed79f2f868d1447e9e3e48d3cc7ca5b8a32015.
 *   Data items read from its text.
 * - LOC: notification CBSE/LOC/X-XII/2026-2027 dated 17-09-2026, downloaded
 *   2026-12-29, SHA-256 da64427d4d41ec851520c16fedbe6b1a6fe6f23e30dd717a02d1f37633c10f04.
 *   The PDF is a scanned image; the data items come from search-result text.
 *
 * The upload Excel templates are only inside the school's Pariksha Sangam
 * login and were not obtained, so both stay "format unverified against
 * official spec" (decision v).
 */
function toFormatSource(spec: BoardCandidateSpec): FormatSource {
  return { ...spec.formatSource };
}

export const CBSE_REGISTRATION_FORMAT: FormatSource = toFormatSource(
  CBSE_CANDIDATE_SPECS.registration,
);
export const CBSE_LOC_FORMAT: FormatSource = toFormatSource(CBSE_CANDIDATE_SPECS.loc);
