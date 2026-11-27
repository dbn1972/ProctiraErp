/**
 * Regenerates manual-role-matrix.json from the user manual (outside the repo):
 *   pnpm --filter @proctira/aitest exec tsx \
 *     src/tracks/t01-permission-matrix/expected/extract-manual-matrix.ts --manual <manual.md>
 * The JSON records the manual path and sha256 so a stale copy is visible.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseManualMatrix } from './manual-matrix.js';

export const MANUAL_MATRIX_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  'manual-role-matrix.json',
);

export function extractManualMatrix(manualPath: string, out = MANUAL_MATRIX_FILE): string {
  const m = parseManualMatrix(readFileSync(manualPath, 'utf8'), manualPath);
  writeFileSync(out, `${JSON.stringify(m, null, 2)}\n`);
  return out;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const i = process.argv.indexOf('--manual');
  const path = i > 0 ? process.argv[i + 1] : undefined;
  if (!path) {
    process.stderr.write('usage: extract-manual-matrix.ts --manual <manual.md> [--out <json>]\n');
    process.exit(2);
  }
  const o = process.argv.indexOf('--out');
  const written = extractManualMatrix(path, o > 0 ? process.argv[o + 1] : undefined);
  process.stdout.write(`${written}\n`);
}
