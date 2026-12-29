/**
 * Statutory candidates that have a code path in this repository. Each statutory PR appends
 * the ids it builds; the evidence for status.md is still the `report:*` reconciliation
 * cases, not this regex check.
 */
import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../../foundation/index.js';

import { discoverGaps } from './discover.js';

const BUILT = [
  // PR-B6: deduction only (per-tenant, per-state slab table); the state PT return is an
  // owner item because the owner named no state.
  'professional-tax',
  // PR-B7: payroll returns from posted runs (format unverified against official spec).
  'pf-ecr',
  'esi-contribution',
  'tds-24q-form16',
  'gratuity-bonus',
];

describe('statutory candidates built in this repository', () => {
  const gaps = discoverGaps(repoRootFromHere());
  it.each(BUILT)('%s has a code path', (id) => {
    expect(gaps.find((g) => g.id === id)?.exists).toBe(true);
  });
});
