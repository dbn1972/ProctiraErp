/**
 * AIT-T13-002: the board-export cohort read must not depend on a join plan.
 *
 * The former `enrollments JOIN students ... ORDER BY national_id LIMIT n`
 * timed out (30 s statement timeout) for a 500-candidate pack on a freshly
 * loaded tenant: with stale statistics the join could be planned as a nested
 * loop that re-scans one table per row of the other. The repository now reads
 * the institution's ENROLLED rows and then those students by id, each a
 * single-table query, and keeps the national-id order.
 */
import { describe, expect, it, vi } from 'vitest';

import { PgGradebookRepository } from './pg-gradebook-repository.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INST = '22222222-2222-4222-8222-222222222222';

interface Student {
  id: string;
  national_id: string | null;
  first_name: string;
  last_name: string;
  enrolled: boolean;
}

/** Fake pool: answers each domain read from `students`; records every statement. */
function fakePool(students: Student[]) {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (text: string, values: unknown[] = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql) || /set_config/i.test(sql)) return { rows: [] };
      statements.push(sql);
      if (/FROM enrollments/i.test(sql)) {
        // Either query shape: the cohort read (student ids) or the old join.
        const enrolled = students.filter((s) => s.enrolled);
        if (/JOIN students/i.test(sql)) {
          const sorted = [...enrolled].sort((a, b) =>
            (a.national_id ?? '\uffff').localeCompare(b.national_id ?? '\uffff'),
          );
          const limit = Number(values[values.length - 1]);
          return {
            rows: sorted
              .slice(0, limit)
              .map((s) => ({ student_id: s.id, ...s, institution_id: INST })),
          };
        }
        return { rows: enrolled.map((s) => ({ student_id: s.id })) };
      }
      if (/FROM students/i.test(sql)) {
        const ids = new Set(values[1] as string[]);
        const rows = students
          .filter((s) => ids.has(s.id))
          .sort((a, b) => (a.national_id ?? '\uffff').localeCompare(b.national_id ?? '\uffff'))
          .map((s) => ({ student_id: s.id, ...s }));
        return { rows };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: vi.fn(async () => client), query: vi.fn() }, statements };
}

function student(i: number, enrolled = true): Student {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    national_id: `NID-${String(i).padStart(4, '0')}`,
    first_name: 'Student',
    last_name: String(i),
    enrolled,
  };
}

describe('AIT-T13-002 board-export cohort read', () => {
  it('reads enrolments and students as single-table queries, never a join', async () => {
    const { pool, statements } = fakePool(Array.from({ length: 5 }, (_, i) => student(i + 1)));
    const repo = new PgGradebookRepository(pool as never);
    await repo.listBoardExportCandidates(TENANT, { institutionId: INST, limit: 500 });
    const cohortReads = statements.filter((s) => /FROM (enrollments|students)\b/i.test(s));
    expect(cohortReads.length).toBeGreaterThan(0);
    for (const sql of cohortReads) {
      expect(sql).not.toMatch(/\bJOIN\b/i);
    }
  });

  it('keeps the national-id order and the requested limit', async () => {
    const all = [student(3), student(1), student(4, false), student(2)];
    const { pool } = fakePool(all);
    const repo = new PgGradebookRepository(pool as never);
    const rows = await repo.listBoardExportCandidates(TENANT, { institutionId: INST, limit: 2 });
    expect(rows.map((r) => r.nationalId)).toEqual(['NID-0001', 'NID-0002']);
    expect(rows.every((r) => r.institutionId === INST)).toBe(true);
  });

  it('AIT-T13-001: without a limit it returns the whole cohort (no default cap)', async () => {
    const { pool } = fakePool(Array.from({ length: 120 }, (_, i) => student(i + 1)));
    const repo = new PgGradebookRepository(pool as never);
    const rows = await repo.listBoardExportCandidates(TENANT, { institutionId: INST });
    expect(rows).toHaveLength(120);
  });
});
