import { describe, expect, it } from 'vitest';

import {
  anonymisedColumns,
  buildInventory,
  diffInventory,
  phiRetentionTables,
  readInventory,
  tableSources,
} from './build-field-inventory.js';
import { tagColumn, type ColumnInfo } from './tagger.js';
import { repoRootFromHere } from '../../../foundation/index.js';

const col = (table: string, column: string, dataType = 'text'): ColumnInfo => ({
  table,
  column,
  dataType,
});

describe('tagColumn (schema snippet)', () => {
  it('tags child identity, identifiers and contact of a student row', () => {
    expect(tagColumn(col('students', 'first_name', 'character varying')).classes).toEqual([
      'personal',
      'child',
    ]);
    expect(tagColumn(col('students', 'national_id', 'character varying')).classes).toEqual([
      'child',
      'identifier',
    ]);
    expect(tagColumn(col('admission_enquiries', 'guardian_phone')).classes).toEqual([
      'child',
      'contact',
    ]);
    expect(tagColumn(col('students', 'date_of_birth', 'date')).classes).toEqual([
      'personal',
      'child',
    ]);
  });

  it('tags every text column of a health table as health and keeps measures', () => {
    expect(tagColumn(col('health_allergies', 'reaction')).classes).toContain('health');
    expect(tagColumn(col('health_measurements', 'bmi', 'numeric')).classes).toContain('health');
    expect(tagColumn(col('counselling_sessions', 'case_notes')).classes).toEqual([
      'personal',
      'child',
      'health',
    ]);
  });

  it('does not tag keys, bookkeeping or reference data', () => {
    expect(tagColumn(col('students', 'tenant_id', 'uuid')).classes).toEqual([]);
    expect(tagColumn(col('students', 'created_at', 'timestamp with time zone')).classes).toEqual(
      [],
    );
    expect(tagColumn(col('assessment_items', 'weight', 'numeric')).classes).toEqual([]);
    expect(tagColumn(col('admission_applications', 'submission_key')).classes).toEqual([]);
    expect(tagColumn(col('hostels', 'address')).classes).toEqual([]);
    expect(tagColumn(col('hr_training_programs', 'name')).classes).toEqual([]);
    expect(tagColumn(col('bell_schedules', 'metadata', 'jsonb')).classes).toEqual([]);
  });

  it('tags copies of personal data in system sinks and money columns', () => {
    expect(tagColumn(col('audit_log_entries', 'after_values', 'jsonb')).classes).toEqual([
      'personal',
    ]);
    expect(tagColumn(col('audit_log_entries', 'ip_address', 'character varying')).classes).toEqual([
      'personal',
    ]);
    expect(tagColumn(col('staff_payroll_lines', 'net_cents', 'bigint')).classes).toEqual([
      'financial',
    ]);
    expect(tagColumn(col('transactional_outbox', 'payload', 'jsonb')).classes).toEqual([
      'personal',
    ]);
  });
});

describe('committed field inventory', () => {
  const repoRoot = repoRootFromHere();

  it('reads the registry sources from the repository', () => {
    expect(tableSources(repoRoot).get('students')).toMatch(/migration\.sql$|\.sql$/);
    expect(anonymisedColumns(repoRoot).has('students.national_id')).toBe(true);
    expect(phiRetentionTables(repoRoot).has('counselling_sessions')).toBe(true);
  });

  it('is consistent with the tagger and overrides for its own columns', () => {
    const inv = readInventory();
    expect(inv.entries.length).toBeGreaterThan(150);
    const columns = inv.entries.map((e) => col(e.table, e.column, e.dataType));
    const rebuilt = buildInventory(columns, repoRoot, {
      columns: Object.fromEntries(
        inv.entries
          .filter((e) => e.tags === 'reviewed')
          .map((e) => [`${e.table}.${e.column}`, { classes: e.classes }]),
      ),
    });
    expect(diffInventory(inv, rebuilt)).toEqual({ added: [], removed: [], reclassified: [] });
    const students = inv.entries.find((e) => e.table === 'students' && e.column === 'national_id');
    expect(students?.anonymised).toBe(true);
    expect(students?.erasure).toContain('student:handled');
  });
});
