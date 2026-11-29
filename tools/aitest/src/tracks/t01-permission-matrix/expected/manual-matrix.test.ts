import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { listCatalogueRoles, listWebRoutes, repoRootFromHere } from '../../../foundation/index.js';
import { manualCellFor, parseCell, parseManualMatrix, type ManualMatrix } from './manual-matrix.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const FIXTURE = `# Appendix A: Glossary

text

# Appendix B: Role matrix

intro

## Role and module access

| Module (chapter) | Platform admin | School admin | Principal | Teacher | Office staff | Bursar | Registrar | Hostel warden | Transport officer | Nurse | Librarian | Parent | Student |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Dashboard (Getting started) | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | →P | →S |
| Fees | Y | Y | Y | – | – | Y | R | – | – | – | – | – | – |
| Admissions | Y | Y | Y | – | – | – | – (note 1) | – | – | – | – | – | – |
| Health registers and health-data access log | – | – | – | – | – | – | – | – | – | – (note 3) | – | – | – |

Notes:

1. Registrars see the entry.
3. Nurses see a card.

## Other roles

| Role | What it can open (from the application code) |
|---|---|
| Health officer | Health records and the health-data access log |
| Finance officer, accountant | **Fees** |

# Appendix C: Error messages
`;

describe('parseManualMatrix', () => {
  const m = parseManualMatrix(FIXTURE, 'fixture.md');

  it('reads 13 role columns, every module row, the notes and the other roles', () => {
    expect(m.columns).toHaveLength(13);
    expect(m.columns[0]).toEqual({ label: 'Platform admin', roleId: 'super-admin' });
    expect(m.columns[11]).toEqual({ label: 'Parent', roleId: 'guardian' });
    expect(m.modules).toEqual([
      'Dashboard',
      'Fees',
      'Admissions',
      'Health registers and health-data access log',
    ]);
    expect(m.cells['Fees']?.['registrar']).toEqual({ value: 'R', notes: [] });
    expect(m.cells['Admissions']?.['registrar']).toEqual({ value: '-', notes: [1] });
    expect(m.cells['Dashboard']?.['student']).toEqual({ value: 'S', notes: [] });
    expect(m.notes['3']).toBe('Nurses see a card.');
    expect(m.otherRoles.map((o) => o.roleIds)).toEqual([
      ['health_officer'],
      ['finance_officer', 'accountant'],
    ]);
    expect(m.source.line).toBe(5);
  });

  it('answers other roles: listed modules and parts open, the rest implied denied', () => {
    expect(manualCellFor(m, 'accountant', 'Fees')?.value).toBe('Y');
    expect(manualCellFor(m, 'accountant', 'Admissions')).toMatchObject({
      value: '-',
      implied: true,
    });
    expect(manualCellFor(m, 'accountant', 'Dashboard')).toMatchObject({
      value: 'Y',
      implied: true,
    });
    const mod = 'Health registers and health-data access log';
    expect(manualCellFor(m, 'health_officer', mod, 'access-log')?.value).toBe('Y');
    expect(manualCellFor(m, 'health_officer', mod, 'registers')?.value).toBe('-');
    expect(manualCellFor(m, 'nobody', 'Fees')).toBeUndefined();
  });

  it('rejects unknown cells and unmapped columns', () => {
    expect(() => parseCell('maybe')).toThrow(/unknown manual cell/);
    expect(() => parseManualMatrix(FIXTURE.replace('| Student |', '| Alumni |'))).toThrow(
      /no role mapping/,
    );
  });
});

describe('committed manual-role-matrix.json', () => {
  const m = JSON.parse(readFileSync(join(HERE, 'manual-role-matrix.json'), 'utf8')) as ManualMatrix;
  const routes = JSON.parse(readFileSync(join(HERE, 'module-routes.json'), 'utf8')) as {
    modules: Record<string, { screens: Array<{ route: string }> }>;
  };

  it('has 13 role columns, the Appendix B rows and the manual sha256', () => {
    expect(m.columns).toHaveLength(13);
    expect(m.modules.length).toBe(30);
    expect(m.source.sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const module of m.modules) expect(Object.keys(m.cells[module] ?? {})).toHaveLength(13);
  });

  it('maps every manual column to a catalogue role', () => {
    const ids = new Set(listCatalogueRoles().map((r) => r.roleId));
    for (const c of m.columns) expect(ids.has(c.roleId), c.roleId).toBe(true);
  });

  it('module-routes.json covers every manual module with existing web routes', () => {
    const web = new Set(listWebRoutes(['web'], repoRootFromHere()).map((r) => r.route));
    expect(Object.keys(routes.modules).sort()).toEqual([...m.modules].sort());
    for (const [module, r] of Object.entries(routes.modules)) {
      for (const s of r.screens) expect(web.has(s.route), `${module}: ${s.route}`).toBe(true);
    }
  });
});
