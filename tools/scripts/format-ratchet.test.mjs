/**
 * PRC-L309 — format-ratchet.mjs compare and output parsing (no Prettier run).
 * Run with: node --test tools/scripts/format-ratchet.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BASELINE_REL,
  EXCLUDE_RE,
  compareFiles,
  unformattedFromOutput,
} from './format-ratchet.mjs';

test('a newly unformatted file outside the baseline is a regression', () => {
  const r = compareFiles(['docs/a.md'], ['docs/a.md', 'apps/web/src/x.ts']);
  assert.deepEqual(r.regressions, ['apps/web/src/x.ts']);
  assert.deepEqual(r.improvements, []);
});

test('a baselined file that is now formatted is an improvement, not a failure', () => {
  const r = compareFiles(['docs/a.md', 'docs/b.md'], ['docs/b.md']);
  assert.deepEqual(r.regressions, []);
  assert.deepEqual(r.improvements, ['docs/a.md']);
});

test('stdout lists and stderr parse errors both count as unformatted', () => {
  const batch = ['a.ts', 'b.json', 'c.md'];
  const found = unformattedFromOutput(
    'a.ts\n',
    '[error] b.json: SyntaxError: Unexpected token (1:2)\n[error] other.ts: ignored\n',
    batch,
  );
  assert.deepEqual(found.sort(), ['a.ts', 'b.json']);
});

test('exclusions match the ci.yml PR Prettier step', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(ci, /dist\|\\\.next\|coverage\|node_modules\|%5F%5Ftests/);
  assert.ok(EXCLUDE_RE.test('apps/web/.next/x.js'));
  assert.ok(EXCLUDE_RE.test('packages/x/dist/y.js'));
  assert.ok(!EXCLUDE_RE.test('apps/web/src/y.ts'));
});

test('the nightly ratchet workflow runs the format ratchet and mobile analyze', () => {
  const wf = readFileSync(
    new URL('../../.github/workflows/lint-ratchet.yml', import.meta.url),
    'utf8',
  );
  assert.match(wf, /node --test tools\/scripts\/format-ratchet\.test\.mjs/);
  assert.match(wf, /node tools\/scripts\/format-ratchet\.mjs --check/);
  assert.match(wf, /working-directory: apps\/mobile[\s\S]*flutter analyze/);
});

test('committed baseline is a sorted file list', () => {
  const doc = JSON.parse(readFileSync(new URL(`../../${BASELINE_REL}`, import.meta.url), 'utf8'));
  assert.ok(Array.isArray(doc.files));
  assert.equal(doc.totalFiles, doc.files.length);
  assert.deepEqual(
    [...doc.files].sort((a, b) => a.localeCompare(b)),
    doc.files,
  );
});
