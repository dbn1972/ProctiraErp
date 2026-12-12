/**
 * PRC-L594 (topic 17, owner-approved 2026-10-27: hide or delete placeholder
 * surfaces): MapDrillDown rendered "Map placeholder" in place of a choropleth
 * and had no consumer, so it was removed from the package and its exports.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as dashboards from './index';

const SRC = dirname(fileURLToPath(import.meta.url));

describe('dashboard widget exports (PRC-L594)', () => {
  it('does not export the MapDrillDown placeholder', () => {
    expect(Object.keys(dashboards)).not.toContain('MapDrillDown');
  });

  it('ships no widget that renders a placeholder map', () => {
    const offenders = readdirSync(SRC)
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) => /map placeholder|placeholder map/i.test(readFileSync(join(SRC, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
