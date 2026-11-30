import { UUID_RE } from '@/lib/validation/uuid';

/**
 * A nurse visit must name a school. An empty string is not a valid institution id.
 */
export function nurseIncidentInstitutionError(
  institutionId: string,
  schoolCount: number,
): string | null {
  if (schoolCount === 0) {
    return 'School directory is empty — add a school before logging a visit.';
  }
  if (!UUID_RE.test(institutionId.trim())) {
    return 'Select a school.';
  }
  return null;
}
