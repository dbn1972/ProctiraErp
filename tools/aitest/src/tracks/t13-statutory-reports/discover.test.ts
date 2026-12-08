import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../../foundation/index.js';

import {
  buildInventory,
  discoverGaps,
  REPORT_FAMILIES,
  renderGapsMd,
  STATUTORY_CANDIDATES,
} from './discover.js';

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 't13-discover-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const pick = (ids: string[]) => STATUTORY_CANDIDATES.filter((c) => ids.includes(c.id));

describe('statutory gap discovery on a fake tree', () => {
  it('a field or a marketing claim is not a report; an export term is', () => {
    const root = tree({
      'apps/web/src/lib/institutions/validation.ts': "z.string().min(1, 'UDISE code is required')",
      'apps/public-website/src/app/page.tsx': "'UDISE+ and census-grade data exports'",
      'packages/backend/staff/src/ecr.ts': 'export function buildEcrFile() { /* ecr export */ }',
      'packages/backend/staff/src/ecr.test.ts': 'professional tax return',
      'packages/backend/auth/src/saml.ts':
        "nameIdFormat ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format'",
      'packages/backend/student/src/profile.ts': '{"udise":"0704","__profile":{"x":1}}',
    });
    const gaps = discoverGaps(
      root,
      pick(['udise-plus-dcf', 'pf-ecr', 'professional-tax', 'cbse-oasis-saras']),
    );
    const by = Object.fromEntries(gaps.map((g) => [g.id, g]));
    expect(by['udise-plus-dcf']).toMatchObject({ exists: false });
    expect(by['udise-plus-dcf']!.fieldHits).toEqual([
      'apps/web/src/lib/institutions/validation.ts:1',
      'packages/backend/student/src/profile.ts:1',
    ]);
    expect(by['cbse-oasis-saras']).toMatchObject({ exists: false });
    expect(by['udise-plus-dcf']!.claimHits).toEqual(['apps/public-website/src/app/page.tsx:1']);
    expect(by['pf-ecr']).toMatchObject({
      exists: true,
      exportHits: ['packages/backend/staff/src/ecr.ts:1'],
    });
    // test files never count
    expect(by['professional-tax']).toMatchObject({ exists: false, exportHits: [] });
    const md = renderGapsMd(gaps, [], 'abcdef1234567890');
    expect(md).toContain('## Missing statutory returns (3 of 4 candidates)');
    expect(md).toContain('| udise-plus-dcf |');
    expect(md).not.toContain('| pf-ecr |');
  });

  it('inventory marks a family missing when its marker or live route is absent', () => {
    const root = tree({
      'packages/backend/fees/src/fees-plugin.ts': 'fastify.get(`${prefix}/reports/dues`',
    });
    const inv = buildInventory(root, new Set(['/api/v1/fees/reports/dues']));
    expect(inv.find((i) => i.id === 'fees-dues')).toMatchObject({ exists: true });
    expect(inv.find((i) => i.id === 'payroll-export')!.exists).toBe(false);
  });
});

describe('inventory against this repository', () => {
  // Shape and a lower bound only: report code changes in PRs that do not run this package's
  // tests. A family whose marker disappears is the nightly case `inventory:<id>:exists`.
  it('lists every report family and finds most of them in the source tree', () => {
    const inv = buildInventory(repoRootFromHere());
    expect(inv.map((i) => i.id)).toEqual(REPORT_FAMILIES.map((f) => f.id));
    expect(inv.filter((i) => i.exists).length).toBeGreaterThanOrEqual(
      Math.ceil(REPORT_FAMILIES.length / 2),
    );
  });
});
