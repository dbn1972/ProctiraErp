/**
 * Duplicate Detection for Student Import
 *
 * Detects duplicates against existing records using configured unique identifiers:
 * 1. National ID match (exact match)
 * 2. Name + Date of Birth match (first name + last name + DOB)
 *
 * Requirements:
 * - 6.8: Duplicate detection on configured unique identifiers (national ID, name+DOB)
 * - 19.5: Flag duplicates and allow user to choose: skip, update, or create
 */

import type {
  ImportStudentRow,
  DuplicateMatch,
  StudentRecord,
  StudentRepository,
} from './types.js';

/**
 * Detect duplicates for a batch of import rows against existing records.
 *
 * Checks two configured unique identifiers:
 * 1. National ID - exact match (case-insensitive)
 * 2. Name + DOB - combination of first name, last name, and date of birth
 *
 * @param tenantId - The tenant context
 * @param rows - Validated import rows (only rows that passed validation)
 * @param repository - Student repository for lookups
 * @returns Array of duplicate matches
 */
export async function detectDuplicates(
  tenantId: string,
  rows: ImportStudentRow[],
  repository: StudentRepository,
): Promise<DuplicateMatch[]> {
  if (repository.findImportMatches) {
    return detectDuplicatesInBatch(tenantId, rows, repository.findImportMatches.bind(repository));
  }
  const duplicates: DuplicateMatch[] = [];

  for (const row of rows) {
    // Check 1: National ID match
    if (row.nationalId) {
      const existing = await repository.findByNationalId(tenantId, row.nationalId);
      if (existing) {
        duplicates.push({
          rowNumber: row.rowNumber,
          existingStudentId: existing.id,
          matchType: 'national_id',
          matchedFields: {
            national_id: row.nationalId,
          },
        });
        // If national ID matches, skip name+DOB check for this row
        continue;
      }
    }

    // Check 2: Name + DOB match
    const matches = await repository.findByNameAndDob(
      tenantId,
      row.firstName.trim(),
      row.lastName.trim(),
      row.dateOfBirth,
    );

    const firstMatch = matches[0];
    if (firstMatch) {
      duplicates.push({
        rowNumber: row.rowNumber,
        existingStudentId: firstMatch.id,
        matchType: 'name_dob',
        matchedFields: {
          first_name: row.firstName,
          last_name: row.lastName,
          date_of_birth: row.dateOfBirth,
        },
      });
    }
  }

  return duplicates;
}

function nameDobKey(firstName: string, lastName: string, dateOfBirth: string): string {
  return `${firstName.trim().toLowerCase()}\u0000${lastName.trim().toLowerCase()}\u0000${dateOfBirth}`;
}

/**
 * PRT-T09-6: the same two checks as the per-row path, against candidates from
 * one set-based lookup for the whole batch. Per-row lookups cost
 * O(rows x tenant students) and missed a name match past the first 100 search hits.
 */
async function detectDuplicatesInBatch(
  tenantId: string,
  rows: ImportStudentRow[],
  findImportMatches: NonNullable<StudentRepository['findImportMatches']>,
): Promise<DuplicateMatch[]> {
  if (rows.length === 0) return [];
  const candidates = await findImportMatches(tenantId, {
    nationalIds: rows.flatMap((row) => (row.nationalId ? [row.nationalId] : [])),
    nameDob: rows.map((row) => ({
      firstName: row.firstName,
      lastName: row.lastName,
      dateOfBirth: row.dateOfBirth,
    })),
  });
  const byNationalId = new Map<string, StudentRecord>();
  const byNameDob = new Map<string, StudentRecord>();
  for (const student of candidates) {
    if (student.nationalId !== null && !byNationalId.has(student.nationalId)) {
      byNationalId.set(student.nationalId, student);
    }
    const key = nameDobKey(student.firstName, student.lastName, student.dateOfBirth);
    if (!byNameDob.has(key)) byNameDob.set(key, student);
  }

  const duplicates: DuplicateMatch[] = [];
  for (const row of rows) {
    const byId = row.nationalId ? byNationalId.get(row.nationalId) : undefined;
    if (row.nationalId && byId) {
      duplicates.push({
        rowNumber: row.rowNumber,
        existingStudentId: byId.id,
        matchType: 'national_id',
        matchedFields: { national_id: row.nationalId },
      });
      continue;
    }
    const byName = byNameDob.get(nameDobKey(row.firstName, row.lastName, row.dateOfBirth));
    if (byName) {
      duplicates.push({
        rowNumber: row.rowNumber,
        existingStudentId: byName.id,
        matchType: 'name_dob',
        matchedFields: {
          first_name: row.firstName,
          last_name: row.lastName,
          date_of_birth: row.dateOfBirth,
        },
      });
    }
  }
  return duplicates;
}
