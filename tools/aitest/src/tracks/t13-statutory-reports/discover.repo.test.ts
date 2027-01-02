/**
 * Statutory reports program: the statutory candidates built so far have a code
 * path in the real tree, and their report families point at existing code.
 * This is the coarse discover signal; the evidence for each report is its
 * `report:statutory:*` reconciliation in the live suite. Later PRs append ids.
 */
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildInventory, discoverGaps } from './discover.js';

const repoRoot = resolve(__dirname, '../../../../..');

const BUILT = [
  'udise-plus-dcf',
  'attendance-register-daywise',
  'tuition-fee-certificate',
  'pm-poshan',
  // PR-B6: deduction only (per-tenant, per-state slab table); the state PT return is an
  // owner item because the owner named no state.
  'professional-tax',
  // PR-CBSE: Class IX/XI registration and Class X/XII LOC data exports.
  'cbse-loc-registration',
  // PR-B7: payroll returns from posted runs (format unverified against official spec).
  'pf-ecr',
  'esi-contribution',
  'tds-24q-form16',
  'gratuity-bonus',
  // PR-C8: Group C files only (no portal integration).
  'apaar-id',
  'rte-reimbursement',
  'nsp-scholarship',
];
const FAMILIES = [
  'statutory-attendance-register',
  'statutory-tuition-fee-certificate',
  'statutory-udise-plus-dcf',
  'statutory-pm-poshan',
  'statutory-cbse-registration',
  'statutory-cbse-loc',
  'statutory-apaar',
  'statutory-rte',
  'statutory-nsp',
];

describe('t13 discover on the repository tree', () => {
  it('finds a code path for every built statutory candidate', () => {
    const gaps = discoverGaps(repoRoot);
    for (const id of BUILT) {
      const g = gaps.find((x) => x.id === id);
      expect(g, id).toBeDefined();
      expect(g!.exists, `${id}: ${g!.exportHits.slice(0, 3).join(', ')}`).toBe(true);
    }
  });

  it('finds the code markers of the statutory report families', () => {
    const inventory = buildInventory(repoRoot);
    for (const id of FAMILIES) {
      const f = inventory.find((x) => x.id === id);
      expect(f, id).toBeDefined();
      expect(f!.missingCode, id).toEqual([]);
      expect(f!.statutory).toBe(true);
    }
  });
});
