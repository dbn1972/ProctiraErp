#!/usr/bin/env node
/**
 * Unit tests for W3-TEST-04 coverage gate.
 * Run with: node --test tools/scripts/assert-coverage-gate.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  aggregateCoverage,
  aggregateFromCoverageFinal,
  coverageGateRequired,
  evaluateCoverage,
} from './assert-coverage-gate.mjs';

test('aggregateCoverage computes weighted percentages', () => {
  const summary = {
    'a.ts': {
      lines: { total: 100, covered: 50, skipped: 0, pct: 50 },
      statements: { total: 100, covered: 50, skipped: 0, pct: 50 },
      functions: { total: 10, covered: 5, skipped: 0, pct: 50 },
      branches: { total: 20, covered: 4, skipped: 0, pct: 20 },
    },
    'b.ts': {
      lines: { total: 100, covered: 100, skipped: 0, pct: 100 },
      statements: { total: 100, covered: 100, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 20, covered: 20, skipped: 0, pct: 100 },
    },
  };
  const agg = aggregateCoverage(summary);
  assert.equal(agg.pct.lines, 75);
  assert.equal(agg.pct.branches, 60);
});

test('evaluateCoverage fails closed when CI requires artifacts but none exist', () => {
  const result = evaluateCoverage({
    artifactPaths: [],
    summaries: [],
    baseline: { requireArtifacts: true, globalMinimum: { lines: 1 } },
    env: { CI: 'true', REQUIRE_COVERAGE_GATE: '1' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /No coverage/i);
});

test('aggregateFromCoverageFinal computes statement coverage', () => {
  const finalMap = {
    'a.ts': { s: { 0: 1, 1: 0, 2: 1, 3: 0, 4: 1 }, f: { 0: 1, 1: 0 }, b: { 0: [1, 0] } },
  };
  const agg = aggregateFromCoverageFinal(finalMap);
  assert.equal(agg.pct.statements, 60);
  assert.equal(agg.pct.functions, 50);
});

test('evaluateCoverage passes when aggregate exceeds floors', () => {
  const summary = {
    'x.ts': {
      lines: { total: 100, covered: 20, skipped: 0, pct: 20 },
      statements: { total: 100, covered: 20, skipped: 0, pct: 20 },
      functions: { total: 10, covered: 2, skipped: 0, pct: 20 },
      branches: { total: 10, covered: 2, skipped: 0, pct: 20 },
    },
  };
  const result = evaluateCoverage({
    artifactPaths: ['/tmp/coverage-summary.json'],
    aggregates: [aggregateCoverage(summary)],
    baseline: {
      requireArtifacts: true,
      globalMinimum: { lines: 5, statements: 5, functions: 5, branches: 3 },
    },
    env: { CI: 'true' },
  });
  assert.equal(result.ok, true);
});

test('evaluateCoverage still fails closed when the executed-task count is absent', () => {
  // No signal from the runner means we cannot prove "nothing to cover", so the
  // strict reading must stand.
  const result = evaluateCoverage({
    artifactPaths: [],
    aggregates: [],
    baseline: { requireArtifacts: true, globalMinimum: { lines: 1 } },
    env: { CI: 'true', REQUIRE_COVERAGE_GATE: '1' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.aggregate, null);
});

test('evaluateCoverage fails closed when tests ran but produced no coverage', () => {
  const result = evaluateCoverage({
    artifactPaths: [],
    aggregates: [],
    baseline: { requireArtifacts: true, globalMinimum: { lines: 1 } },
    env: { CI: 'true', REQUIRE_COVERAGE_GATE: '1', COVERAGE_GATE_EXECUTED_TASKS: '1' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /No coverage/i);
});

test('evaluateCoverage is satisfied when the affected filter ran no test tasks', () => {
  const result = evaluateCoverage({
    artifactPaths: [],
    aggregates: [],
    baseline: { requireArtifacts: true, globalMinimum: { lines: 1 } },
    env: { CI: 'true', REQUIRE_COVERAGE_GATE: '1', COVERAGE_GATE_EXECUTED_TASKS: '0' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.noAffectedTestTasks, true);
  assert.deepEqual(result.errors, []);
});

test('main reports the no-artifacts reason instead of throwing on a null aggregate', async () => {
  const { main } = await import('./assert-coverage-gate.mjs');
  const errors = [];
  const originalError = console.error;
  console.error = (message) => errors.push(String(message));
  try {
    // An empty directory yields no artifacts; with no executed-task signal the
    // gate must exit 1 with its message rather than raise a TypeError.
    const code = main([mkdtempSync(join(tmpdir(), 'coverage-gate-'))], {
      CI: 'true',
      REQUIRE_COVERAGE_GATE: '1',
    });
    assert.equal(code, 1);
    assert.match(errors.join(' '), /No coverage artifacts found/i);
  } finally {
    console.error = originalError;
  }
});

test('PRC-M558 CI ignores ALLOW_COVERAGE_SKIP=1', () => {
  assert.equal(coverageGateRequired({ CI: 'true', ALLOW_COVERAGE_SKIP: '1' }), true);
  assert.equal(coverageGateRequired({ CI: '1', ALLOW_COVERAGE_SKIP: '1' }), true);
});

test('PRC-M558 REQUIRE_COVERAGE_GATE=1 ignores ALLOW_COVERAGE_SKIP=1', () => {
  assert.equal(
    coverageGateRequired({ REQUIRE_COVERAGE_GATE: '1', ALLOW_COVERAGE_SKIP: '1' }),
    true,
  );
});

test('PRC-M558 local runs stay optional', () => {
  assert.equal(coverageGateRequired({}), false);
  assert.equal(coverageGateRequired({ ALLOW_COVERAGE_SKIP: '1' }), false);
});

function metricSummary(pct) {
  const m = { total: 100, covered: pct, skipped: 0, pct };
  return { 'x.ts': { lines: m, statements: m, functions: m, branches: m } };
}

test('PRC-M558 a package below its measured floor fails even when the aggregate passes', () => {
  const root = '/repo';
  const result = evaluateCoverage({
    artifactPaths: [
      '/repo/packages/backend/fees/coverage/coverage-summary.json',
      '/repo/apps/web/coverage/coverage-final.json',
    ],
    aggregates: [aggregateCoverage(metricSummary(40)), aggregateCoverage(metricSummary(95))],
    baseline: {
      requireArtifacts: true,
      globalMinimum: { lines: 5, statements: 5, functions: 5, branches: 3 },
      packageMinimum: {
        'packages/backend/fees': { lines: 60, statements: 60, functions: 60, branches: 60 },
        'apps/web': { lines: 50, statements: 50, functions: 50, branches: 50 },
      },
    },
    env: { CI: 'true' },
    root,
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /Package packages\/backend\/fees lines coverage 40\.00%/);
  assert.doesNotMatch(result.errors.join('\n'), /apps\/web/);
});

test('PRC-M558 a package with no measured entry must meet the global floor', () => {
  const result = evaluateCoverage({
    artifactPaths: ['/repo/packages/backend/new-pkg/coverage/coverage-summary.json'],
    aggregates: [aggregateCoverage(metricSummary(30))],
    baseline: {
      requireArtifacts: true,
      globalMinimum: { lines: 5, statements: 5, functions: 47, branches: 58 },
      packageMinimum: {},
    },
    env: { CI: 'true' },
    root: '/repo',
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /new-pkg functions .* global floor/);
});

test('PRC-M558 a metric with no measured code (total 0) is not checked', () => {
  const zeroFns = {
    'x.ts': {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 0, covered: 0, skipped: 0, pct: 100 },
      branches: { total: 0, covered: 0, skipped: 0, pct: 100 },
    },
  };
  const result = evaluateCoverage({
    artifactPaths: ['/repo/themes/default-theme/coverage/coverage-summary.json'],
    aggregates: [aggregateCoverage(zeroFns)],
    baseline: {
      requireArtifacts: true,
      globalMinimum: { lines: 5, statements: 5, functions: 0, branches: 0 },
      packageMinimum: { 'themes/default-theme': { lines: 95, statements: 95, functions: 50 } },
    },
    env: { CI: 'true' },
    root: '/repo',
  });
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('PRC-M558 committed baseline holds measured per-package floors above the old 5/3', async () => {
  const { readFileSync } = await import('node:fs');
  const baseline = JSON.parse(
    readFileSync(new URL('./coverage-gate-baseline.json', import.meta.url), 'utf8'),
  );
  assert.ok(baseline.globalMinimum.functions > 5);
  assert.ok(baseline.globalMinimum.branches > 3);
  const packages = Object.keys(baseline.packageMinimum ?? {});
  assert.ok(packages.length >= 80, `expected measured floors, got ${packages.length}`);
  assert.ok(baseline.packageMinimum['apps/api-gateway'].lines >= 70);
});

test('PRC-M558 CI with ALLOW_COVERAGE_SKIP=1 and no artifacts still fails closed', () => {
  const result = evaluateCoverage({
    artifactPaths: [],
    aggregates: [],
    baseline: { globalMinimum: { lines: 5 }, requireArtifacts: true },
    env: { CI: 'true', ALLOW_COVERAGE_SKIP: '1' },
  });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /No coverage artifacts/);
});
