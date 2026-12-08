/**
 * PRC-M348: programme eligibility evaluator.
 *
 * Every configured criterion must hold. A criterion whose fact the server cannot
 * confirm (no declared GPA or income, unknown gender/area, no date of birth) fails
 * closed. `requiredDocuments` and `gpaScaleMax` are checked elsewhere.
 */
import type { AcademicRecord, EligibilityCriteria, FinancialInfo } from './schemas.js';

export interface EligibilityFacts {
  academicRecords: readonly Pick<AcademicRecord, 'educationLevel' | 'gpa'>[];
  financialInfo: Pick<FinancialInfo, 'familyIncome'>;
  institutionId: string;
  /** Server-derived (PRC-L345); null when the record cannot confirm it. */
  areaId: string | null;
  gender: string | null;
  /** Applicant date of birth (YYYY-MM-DD) from the student record; null when unknown. */
  dateOfBirth: string | null;
  /** Evaluation day (YYYY-MM-DD). */
  today: string;
}

export interface EligibilityFailure {
  field: keyof EligibilityCriteria;
  message: string;
}

/** Whole years between `dateOfBirth` and `today` (both YYYY-MM-DD). */
function ageOn(dateOfBirth: string, today: string): number | null {
  const birth = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateOfBirth);
  const now = /^(\d{4})-(\d{2})-(\d{2})/.exec(today);
  if (!birth || !now) return null;
  const [, birthYear = '', birthMonth = '', birthDay = ''] = birth;
  const [, year = '', month = '', day = ''] = now;
  let age = Number(year) - Number(birthYear);
  if (month + day < birthMonth + birthDay) age -= 1;
  return age;
}

export function evaluateEligibility(
  criteria: EligibilityCriteria,
  facts: EligibilityFacts,
): EligibilityFailure[] {
  const failures: EligibilityFailure[] = [];
  const fail = (field: keyof EligibilityCriteria, message: string) =>
    failures.push({ field, message });

  if (criteria.minGPA !== undefined) {
    const best = Math.max(
      ...facts.academicRecords.map((r) => (typeof r.gpa === 'number' ? r.gpa : -Infinity)),
    );
    if (!(best >= criteria.minGPA)) {
      fail('minGPA', `A declared GPA of at least ${criteria.minGPA} is required`);
    }
  }
  if (criteria.maxAge !== undefined) {
    const age = facts.dateOfBirth ? ageOn(facts.dateOfBirth, facts.today) : null;
    if (age === null || age > criteria.maxAge) {
      fail('maxAge', `Applicants must be at most ${criteria.maxAge} years old`);
    }
  }
  if (criteria.genders !== undefined && criteria.genders.length > 0) {
    if (!facts.gender || !criteria.genders.includes(facts.gender)) {
      fail('genders', 'The applicant gender on record is not eligible for this programme');
    }
  }
  if (criteria.areaIds !== undefined && criteria.areaIds.length > 0) {
    if (!facts.areaId || !criteria.areaIds.includes(facts.areaId)) {
      fail('areaIds', 'The applicant area is not eligible for this programme');
    }
  }
  if (criteria.institutionIds !== undefined && criteria.institutionIds.length > 0) {
    if (!criteria.institutionIds.includes(facts.institutionId)) {
      fail('institutionIds', 'The applicant institution is not eligible for this programme');
    }
  }
  if (criteria.educationLevels !== undefined && criteria.educationLevels.length > 0) {
    const levels = criteria.educationLevels;
    if (!facts.academicRecords.some((r) => levels.includes(r.educationLevel))) {
      fail('educationLevels', 'No academic record is at an eligible education level');
    }
  }
  if (criteria.maxFamilyIncome !== undefined) {
    const income = facts.financialInfo.familyIncome;
    if (typeof income !== 'number' || income > criteria.maxFamilyIncome) {
      fail(
        'maxFamilyIncome',
        `A declared family income of at most ${criteria.maxFamilyIncome} is required`,
      );
    }
  }
  return failures;
}
