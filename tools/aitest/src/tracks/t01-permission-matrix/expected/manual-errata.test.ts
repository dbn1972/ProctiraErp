import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ModuleRoutes } from '../compare.js';
import {
  indexManualErrata,
  loadManualErrata,
  validateManualErrata,
  type ManualErrata,
} from './manual-errata.js';
import type { ManualMatrix } from './manual-matrix.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const readJson = <T>(f: string): T => JSON.parse(readFileSync(join(HERE, f), 'utf8')) as T;
const manual = readJson<ManualMatrix>('manual-role-matrix.json');
const moduleRoutes = readJson<ModuleRoutes>('module-routes.json');

describe('t01 manual errata', () => {
  it('every committed entry names a finding and a source and is not stale', () => {
    expect(validateManualErrata(loadManualErrata(), manual, moduleRoutes)).toEqual([]);
  });

  it('flags entries without a finding or source, unknown modules and stale cells', () => {
    const staffAttendance = manual.cells['Attendance']?.['staff']?.value;
    expect(staffAttendance).toBeDefined();
    const bad: ManualErrata = {
      entries: [
        {
          kind: 'cell',
          findings: [],
          source: 'x',
          role: 'staff',
          module: 'Attendance',
          value: '-',
        },
        {
          kind: 'cell',
          findings: ['AIT-T01-1'],
          source: ' ',
          role: 'staff',
          module: 'Nope',
          value: 'R',
        },
        {
          kind: 'cell',
          findings: ['AIT-T01-011'],
          source: 'x',
          role: 'staff',
          module: 'Attendance',
          value: staffAttendance!,
        },
        {
          kind: 'cell',
          findings: ['AIT-T01-011'],
          source: 'x',
          role: 'staff',
          module: 'Attendance',
          value: '-',
          routes: ['/not-a-screen'],
        },
        {
          kind: 'api-read',
          findings: ['AIT-T01-008'],
          source: 'x',
          role: 'staff',
          module: 'Attendance',
          path: '/api/v1/not-a-read',
        },
        { kind: 'role', findings: ['AIT-T01-015'], source: 'x', role: 'not_in_the_manual' },
      ],
    };
    const problems = validateManualErrata(bad, manual, moduleRoutes);
    expect(problems.some((p) => p.startsWith('entry 0') && p.includes('names no finding'))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith('entry 1') && p.includes('bad finding id'))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith('entry 1') && p.includes('empty source'))).toBe(true);
    expect(
      problems.some((p) => p.startsWith('entry 1') && p.includes('unknown manual module')),
    ).toBe(true);
    expect(problems.some((p) => p.startsWith('entry 2') && p.includes('stale'))).toBe(true);
    expect(problems.some((p) => p.startsWith('entry 3') && p.includes('not a screen'))).toBe(true);
    expect(problems.some((p) => p.startsWith('entry 4') && p.includes('not an API read'))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith('entry 5') && p.includes('does not name'))).toBe(true);
  });

  it('applies cell, route-scoped cell, api-read and role errata', () => {
    const index = indexManualErrata({
      entries: [
        {
          kind: 'cell',
          findings: ['AIT-T01-011'],
          source: 's',
          role: 'staff',
          module: 'Attendance',
          value: '-',
        },
        {
          kind: 'cell',
          findings: ['AIT-T01-004'],
          source: 's',
          role: 'admin',
          module: 'Audit logs, Billing, Tenant lifecycle',
          value: 'R',
          routes: ['/audit-logs'],
        },
        {
          kind: 'api-read',
          findings: ['AIT-T01-004'],
          source: 's',
          role: 'admin',
          module: 'Audit logs, Billing, Tenant lifecycle',
          path: '/api/v1/audit-logs',
        },
        { kind: 'role', findings: ['AIT-T01-015'], source: 's', role: 'health_officer' },
      ],
    });
    expect(index.cellFor(manual, 'staff', 'Attendance')?.value).toBe('-');
    expect(index.cellFor(manual, 'teacher', 'Attendance')).toEqual(
      indexManualErrata(undefined).cellFor(manual, 'teacher', 'Attendance'),
    );
    const audit = 'Audit logs, Billing, Tenant lifecycle';
    expect(index.cellFor(manual, 'admin', audit)?.value).toBe('-');
    expect(index.cellFor(manual, 'admin', audit, undefined, '/audit-logs')?.value).toBe('R');
    expect(index.cellFor(manual, 'admin', audit, undefined, '/billing')?.value).toBe('-');
    expect(index.isDocumentedRead('admin', audit, '/api/v1/audit-logs')).toBe(true);
    expect(index.isDocumentedRead('admin', audit, '/api/v1/billing/plans')).toBe(false);
    expect(index.isDocumentedRead('principal', audit, '/api/v1/audit-logs')).toBe(false);
    expect(index.roleErratum('health_officer')?.findings).toEqual(['AIT-T01-015']);
    expect(index.roleErratum('staff')).toBeUndefined();
  });
});
