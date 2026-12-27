/**
 * PRC-M290 / PRC-M155 (owner decision 2026-11-21): institution type, sector and
 * ownership are catalogue UUIDs (db/sql/381_institution_lookup_catalogue.sql),
 * not free-text codes. `institutions.type/sector/ownership` store the id.
 */

export type InstitutionLookupKind = 'type' | 'sector' | 'ownership';

/** One catalogue row as served by `GET /institutions/lookups`. */
export interface InstitutionLookupEntry {
  id: string;
  kind: InstitutionLookupKind;
  code: string;
  name: string;
}

/** Lookup lists grouped for the institution form. */
export interface InstitutionLookups {
  types: InstitutionLookupEntry[];
  sectors: InstitutionLookupEntry[];
  ownerships: InstitutionLookupEntry[];
}

/**
 * The rows 381 seeds, in display order. Used by the in-memory adapter; the
 * Postgres adapter reads the table.
 */
export const DEFAULT_INSTITUTION_LOOKUPS: readonly InstitutionLookupEntry[] = Object.freeze([
  {
    id: '00000000-0000-4000-8000-000000000013',
    kind: 'type',
    code: 'pre_primary',
    name: 'Pre-Primary',
  },
  {
    id: '00000000-0000-4000-8000-000000000010',
    kind: 'type',
    code: 'primary',
    name: 'Primary School',
  },
  {
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'type',
    code: 'secondary',
    name: 'Secondary School',
  },
  {
    id: '00000000-0000-4000-8000-000000000014',
    kind: 'type',
    code: 'senior_secondary',
    name: 'Senior Secondary',
  },
  { id: '00000000-0000-4000-8000-000000000015', kind: 'type', code: 'school', name: 'School' },
  {
    id: '00000000-0000-4000-8000-000000000012',
    kind: 'type',
    code: 'university',
    name: 'University',
  },
  { id: '00000000-0000-4000-8000-000000000020', kind: 'sector', code: 'public', name: 'Public' },
  {
    id: '00000000-0000-4000-8000-000000000023',
    kind: 'sector',
    code: 'government',
    name: 'Government',
  },
  { id: '00000000-0000-4000-8000-000000000021', kind: 'sector', code: 'private', name: 'Private' },
  {
    id: '00000000-0000-4000-8000-000000000022',
    kind: 'sector',
    code: 'faith_based',
    name: 'Faith-based',
  },
  {
    id: '00000000-0000-4000-8000-000000000030',
    kind: 'ownership',
    code: 'government',
    name: 'Government',
  },
  {
    id: '00000000-0000-4000-8000-000000000031',
    kind: 'ownership',
    code: 'private',
    name: 'Private',
  },
  { id: '00000000-0000-4000-8000-000000000032', kind: 'ownership', code: 'mixed', name: 'Mixed' },
] satisfies InstitutionLookupEntry[]);

/** Group catalogue rows (already in display order) by kind. */
export function groupInstitutionLookups(
  entries: readonly InstitutionLookupEntry[],
): InstitutionLookups {
  return {
    types: entries.filter((e) => e.kind === 'type'),
    sectors: entries.filter((e) => e.kind === 'sector'),
    ownerships: entries.filter((e) => e.kind === 'ownership'),
  };
}
