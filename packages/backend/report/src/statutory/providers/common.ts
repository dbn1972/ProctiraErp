/**
 * Shared tenant-scoped reads for the statutory providers. Every statement runs
 * inside `withPgTenant` (statutory/fetch.ts) and also filters `tenant_id = $1`
 * explicitly, as loadExamResults does.
 */
import { NotFoundError } from '@proctira/common';
import type { PgQueryable } from '@proctira/database';

import type { ReportColumn } from '../../generators.js';
import { INSTITUTION_FIELD_KEYS, readCustomText, STUDENT_FIELD_KEYS } from '../field-keys.js';
import type { StatutorySchoolScope } from '../types.js';

/** Export-gaps columns for gaps that name a student (PR-C8; same columns as PR-CBSE). */
export const STUDENT_GAP_COLUMNS: ReportColumn[] = [
  { name: 'studentId', label: 'Student ID' },
  { name: 'admissionNo', label: 'Admission no' },
  { name: 'field', label: 'Field' },
  { name: 'problem', label: 'Problem' },
  { name: 'detail', label: 'Detail' },
  { name: 'capture', label: 'Where to capture it' },
];

const JSON_KEY = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * PR-C8 PII minimisation: a SQL expression that projects only `keys` out of a
 * `custom_data` column, so keys a school added for other purposes (an Aadhaar
 * number, income) never leave the database. Keys are code constants from
 * field-keys.ts; anything that is not a plain identifier is refused.
 */
export function customDataSubset(column: string, keys: readonly string[]): string {
  const unique = [...new Set(keys)];
  for (const key of unique) {
    if (!JSON_KEY.test(key)) throw new Error(`custom_data key '${key}' is not a plain identifier`);
  }
  return `jsonb_build_object(${unique.map((k) => `'${k}', ${column}->'${k}'`).join(', ')})`;
}

/** `students.admission_number` when set, else the documented custom_data key. */
export function admissionNoOf(admissionNumber: string | null, customData: unknown): string {
  return (
    (admissionNumber ?? '').trim() ||
    readCustomText(customData, STUDENT_FIELD_KEYS.admissionNo) ||
    ''
  );
}

/** ISO date `YYYY-MM-DD` as `DD/MM/YYYY`. */
export function dmy(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/**
 * PR-A review S-1: 404 when a school-bound caller addresses a record of a school
 * outside `schools` (the same 404 as a missing record, as assertInstitutionInScope
 * does). Takes the resolved list instead of the principal so that an empty list
 * denies every school.
 */
export function assertSchoolInScope(
  schools: StatutorySchoolScope,
  institutionId: string | null | undefined,
  notFoundMessage: string,
): void {
  if (schools === null) return;
  if (!institutionId || !schools.includes(institutionId.toLowerCase())) {
    throw new NotFoundError(notFoundMessage);
  }
}

/** `schools` as a `$n::uuid[]` parameter: null means no school restriction. */
export function schoolsParam(schools: StatutorySchoolScope): string[] | null {
  return schools === null ? null : [...schools];
}

export interface InstitutionRow {
  id: string;
  name: string;
  code: string;
  type: string;
  sector: string;
  ownership: string;
  customData: unknown;
  boardCode: string | null;
  boardName: string | null;
}

const INSTITUTION_SELECT = `SELECT i.id::text AS id, i.name, i.code, i.type, i.sector, i.ownership, i.custom_data,
            b.code AS board_code, b.name AS board_name
       FROM institutions i
       LEFT JOIN boards b ON b.id = i.board_id AND b.tenant_id = i.tenant_id`;

interface InstitutionDbRow {
  id: string;
  name: string;
  code: string;
  type: string;
  sector: string;
  ownership: string;
  custom_data: unknown;
  board_code: string | null;
  board_name: string | null;
}

function toInstitution(row: InstitutionDbRow): InstitutionRow {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    type: row.type,
    sector: row.sector,
    ownership: row.ownership,
    customData: row.custom_data,
    boardCode: row.board_code,
    boardName: row.board_name,
  };
}

export async function loadInstitution(
  client: PgQueryable,
  tenantId: string,
  institutionId: string,
): Promise<InstitutionRow> {
  const { rows } = await client.query(
    `${INSTITUTION_SELECT}
      WHERE i.tenant_id = $1 AND i.id = $2::uuid AND i.deleted_at IS NULL`,
    [tenantId, institutionId],
  );
  const row = rows[0] as InstitutionDbRow | undefined;
  if (!row) throw new NotFoundError(`Institution '${institutionId}' not found`);
  return toInstitution(row);
}

/** {@link loadInstitution}, with a 404 first when the school is outside `schools` (S-1). */
export async function loadInstitutionInScope(
  client: PgQueryable,
  tenantId: string,
  institutionId: string,
  schools: StatutorySchoolScope,
): Promise<InstitutionRow> {
  assertSchoolInScope(schools, institutionId, `Institution '${institutionId}' not found`);
  return loadInstitution(client, tenantId, institutionId);
}

/** The tenant's live institutions among `ids`, by id (missing or deleted ids are absent). */
export async function loadInstitutions(
  client: PgQueryable,
  tenantId: string,
  ids: readonly string[],
): Promise<Map<string, InstitutionRow>> {
  if (ids.length === 0) return new Map();
  const { rows } = await client.query(
    `${INSTITUTION_SELECT}
      WHERE i.tenant_id = $1 AND i.id = ANY($2::uuid[]) AND i.deleted_at IS NULL`,
    [tenantId, [...ids]],
  );
  return new Map((rows as InstitutionDbRow[]).map((r) => [r.id, toInstitution(r)]));
}

/** UDISE code: the documented custom_data key when set, else `institutions.code` (the form's UDISE field). */
export function udiseCodeOf(institution: InstitutionRow): string {
  return readCustomText(institution.customData, INSTITUTION_FIELD_KEYS.udise) ?? institution.code;
}

/**
 * Holiday and break dates of the academic calendar between `start` and `end`
 * that apply to `institutionId` (tenant-wide events included) — the AIT-T13-006
 * rule loadAttendance uses.
 */
export async function loadHolidayDates(
  client: PgQueryable,
  tenantId: string,
  institutionId: string,
  start: string,
  end: string,
): Promise<Set<string>> {
  const { rows } = await client.query(
    `SELECT DISTINCT d::date::text AS day
       FROM academic_calendar_events e
       CROSS JOIN LATERAL generate_series(GREATEST(e.start_date, $3::date), LEAST(e.end_date, $4::date),
                                          interval '1 day') AS d
      WHERE e.tenant_id = $1
        AND e.kind IN ('holiday', 'break')
        AND (e.institution_id IS NULL OR e.institution_id = $2::uuid)
        AND e.start_date <= $4::date AND e.end_date >= $3::date`,
    [tenantId, institutionId, start, end],
  );
  return new Set((rows as Array<{ day: string }>).map((r) => r.day));
}

export function fullName(first: string | null, last: string | null): string {
  return [first, last]
    .map((v) => (v ?? '').trim())
    .filter(Boolean)
    .join(' ');
}

/** Numeric-aware order for roll numbers held as free text; missing values last. */
export function compareRoll(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}
