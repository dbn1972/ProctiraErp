#!/usr/bin/env node
/**
 * W3-TEST-04 — assert unit-test coverage artifacts exist and meet baseline floors.
 *
 * Walks the workspace for coverage/coverage-summary.json files (Vitest v8 /
 * Istanbul format) and aggregates totals. Fails closed in CI when no artifacts
 * are found or aggregate percentages fall below tools/scripts/coverage-gate-baseline.json.
 *
 * PRC-M558: CI only runs turbo-affected packages, so one global floor has to
 * sit below the weakest package. The baseline therefore also holds measured
 * per-package floors (`packageMinimum`, keyed by the directory that owns the
 * `coverage/` folder). Each affected package must meet its own floor; a
 * package with no entry must meet `globalMinimum`. A metric with no measured
 * code (total 0) is not checked.
 *
 * Usage:
 *   node tools/scripts/assert-coverage-gate.mjs [repo-root]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_BASELINE = {
  globalMinimum: { lines: 5, statements: 5, functions: 5, branches: 3 },
  requireArtifacts: true,
};

function ciEnv(env) {
  return env.CI === 'true' || env.CI === '1';
}
/**
 * PRC-M558: REQUIRE_COVERAGE_GATE=1 or CI always require the gate, regardless
 * of ALLOW_COVERAGE_SKIP. The skip variable only matters for local (non-CI)
 * runs, which are already optional.
 */
export function coverageGateRequired(env = process.env) {
  return env.REQUIRE_COVERAGE_GATE === '1' || ciEnv(env);
}
/** True when ALLOW_COVERAGE_SKIP is set but ignored because the gate is required. */
export function coverageSkipIgnored(env = process.env) {
  return env.ALLOW_COVERAGE_SKIP !== undefined && coverageGateRequired(env);
}

function loadBaseline(root) {
  const path = join(root, 'tools/scripts/coverage-gate-baseline.json');
  try {
    return { ...DEFAULT_BASELINE, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return DEFAULT_BASELINE;
  }
}

function walkCoverageArtifacts(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.next')
        continue;
      walkCoverageArtifacts(full, out);
      continue;
    }
    if (entry.name === 'coverage-summary.json' || entry.name === 'coverage-final.json') {
      out.push(full);
    }
  }
  return out;
}

/**
 * @param {Record<string, unknown>} finalMap Istanbul coverage-final.json payload
 */
export function aggregateFromCoverageFinal(finalMap) {
  const keys = ['lines', 'statements', 'functions', 'branches'];
  const totals = Object.fromEntries(keys.map((k) => [k, { covered: 0, total: 0 }]));

  for (const entry of Object.values(finalMap)) {
    if (!entry || typeof entry !== 'object') continue;
    const statements = entry.s ?? {};
    const functions = entry.f ?? {};
    const branches = entry.b ?? {};

    for (const count of Object.values(statements)) {
      totals.statements.total += 1;
      if (Number(count) > 0) totals.statements.covered += 1;
    }
    for (const count of Object.values(functions)) {
      totals.functions.total += 1;
      if (Number(count) > 0) totals.functions.covered += 1;
    }
    for (const branchHits of Object.values(branches)) {
      if (Array.isArray(branchHits)) {
        for (const hit of branchHits) {
          totals.branches.total += 1;
          if (Number(hit) > 0) totals.branches.covered += 1;
        }
      }
    }
    // Vitest v8 maps statements ≈ lines for gate purposes.
    totals.lines.total += Object.keys(statements).length;
    totals.lines.covered += Object.values(statements).filter((n) => Number(n) > 0).length;
  }

  const pct = {};
  for (const key of keys) {
    const { covered, total } = totals[key];
    pct[key] = total > 0 ? (covered / total) * 100 : 0;
  }
  return { totals, pct };
}

function loadArtifactAggregate(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (path.endsWith('coverage-summary.json')) {
    return aggregateCoverage(raw);
  }
  return aggregateFromCoverageFinal(raw);
}

/**
 * @param {Record<string, { lines?: { pct?: number }, statements?: { pct?: number }, functions?: { pct?: number }, branches?: { pct?: number } }>} summary
 */
export function aggregateCoverage(summary) {
  const keys = ['lines', 'statements', 'functions', 'branches'];
  const totals = Object.fromEntries(keys.map((k) => [k, { covered: 0, total: 0 }]));

  for (const entry of Object.values(summary)) {
    if (!entry || typeof entry !== 'object') continue;
    for (const key of keys) {
      const metric = entry[key];
      if (!metric || typeof metric !== 'object') continue;
      const covered = Number(metric.covered ?? 0);
      const total = Number(metric.total ?? 0);
      totals[key].covered += covered;
      totals[key].total += total;
    }
  }

  const pct = {};
  for (const key of keys) {
    const { covered, total } = totals[key];
    pct[key] = total > 0 ? (covered / total) * 100 : 0;
  }
  return { totals, pct };
}

/**
 * Package directory that owns a coverage artifact, as a repo-relative POSIX
 * path (`packages/backend/fees/coverage/coverage-final.json` →
 * `packages/backend/fees`).
 */
export function packageKeyForArtifact(artifactPath, root = '') {
  const rel = (root ? relative(root, artifactPath) : artifactPath).split('\\').join('/');
  const idx = rel.lastIndexOf('/coverage/');
  if (idx >= 0) return rel.slice(0, idx);
  return rel.startsWith('coverage/') ? '.' : rel;
}

/**
 * Per-package aggregate: `{ [packageKey]: { totals, pct } }`. A package's
 * coverage-final.json and coverage-summary.json are summed; both describe the
 * same files, so the percentages do not change.
 */
export function aggregateByPackage(artifactPaths, aggregates, root = '') {
  const keys = ['lines', 'statements', 'functions', 'branches'];
  const out = {};
  artifactPaths.forEach((path, index) => {
    const agg = aggregates[index];
    if (!agg) return;
    const key = packageKeyForArtifact(path, root);
    out[key] ??= { totals: Object.fromEntries(keys.map((k) => [k, { covered: 0, total: 0 }])) };
    for (const metric of keys) {
      out[key].totals[metric].covered += agg.totals[metric].covered;
      out[key].totals[metric].total += agg.totals[metric].total;
    }
  });
  for (const entry of Object.values(out)) {
    entry.pct = Object.fromEntries(
      keys.map((k) => [
        k,
        entry.totals[k].total > 0 ? (entry.totals[k].covered / entry.totals[k].total) * 100 : 0,
      ]),
    );
  }
  return out;
}

export function evaluateCoverage({
  artifactPaths,
  aggregates,
  baseline,
  env = process.env,
  root = '',
}) {
  const errors = [];
  const required = coverageGateRequired(env);

  if (required && baseline.requireArtifacts && artifactPaths.length === 0) {
    // An affected-package filter can legitimately select no test-bearing
    // workspace (for example a docs- or tooling-only change). That must not be
    // reported as a missing-coverage failure, but "tests ran and produced no
    // coverage" still must. The runner reports its executed task count so the
    // two cases stay distinguishable instead of both looking like zero
    // artifacts. Absent the signal we keep the strict, fail-closed reading.
    if (env.COVERAGE_GATE_EXECUTED_TASKS === '0') {
      return {
        ok: true,
        errors: [],
        aggregate: null,
        artifactCount: 0,
        skipped: true,
        noAffectedTestTasks: true,
      };
    }
    errors.push(
      'No coverage artifacts found (coverage-summary.json or coverage-final.json) — unit tests must run with --coverage in CI (W3-TEST-04)',
    );
    return { ok: false, errors, aggregate: null, artifactCount: 0 };
  }

  if (artifactPaths.length === 0) {
    return { ok: true, errors: [], aggregate: null, artifactCount: 0, skipped: true };
  }

  const keys = ['lines', 'statements', 'functions', 'branches'];
  const totals = Object.fromEntries(keys.map((k) => [k, { covered: 0, total: 0 }]));
  for (const agg of aggregates) {
    for (const key of keys) {
      totals[key].covered += agg.totals[key].covered;
      totals[key].total += agg.totals[key].total;
    }
  }
  const aggregate = {
    totals,
    pct: Object.fromEntries(
      keys.map((key) => [
        key,
        totals[key].total > 0 ? (totals[key].covered / totals[key].total) * 100 : 0,
      ]),
    ),
  };
  const floor = baseline.globalMinimum ?? DEFAULT_BASELINE.globalMinimum;

  for (const key of Object.keys(floor)) {
    const minimum = Number(floor[key] ?? 0);
    const actual = aggregate.pct[key] ?? 0;
    if (actual + 1e-6 < minimum) {
      errors.push(
        `Aggregate ${key} coverage ${actual.toFixed(2)}% is below floor ${minimum}% (W3-TEST-04)`,
      );
    }
  }

  // PRC-M558: measured per-package floors. Only active when the baseline
  // carries packageMinimum, so a baseline without it keeps the global check.
  const packageFloors = baseline.packageMinimum;
  const packages = aggregateByPackage(artifactPaths, aggregates, root);
  if (packageFloors && typeof packageFloors === 'object') {
    for (const [pkg, entry] of Object.entries(packages).sort(([a], [b]) => a.localeCompare(b))) {
      const pkgFloor = packageFloors[pkg] ?? floor;
      const source = packageFloors[pkg] ? 'its measured floor' : 'the global floor (no entry)';
      for (const key of Object.keys(pkgFloor)) {
        if (entry.totals[key]?.total === 0) continue;
        const minimum = Number(pkgFloor[key] ?? 0);
        const actual = entry.pct[key] ?? 0;
        if (actual + 1e-6 < minimum) {
          errors.push(
            `Package ${pkg} ${key} coverage ${actual.toFixed(2)}% is below ${source} ${minimum}% (PRC-M558)`,
          );
        }
      }
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    aggregate,
    packages,
    artifactCount: artifactPaths.length,
  };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const root = argv[0] ?? join(fileURLToPath(new URL('.', import.meta.url)), '../..');
  const baseline = loadBaseline(root);
  if (coverageSkipIgnored(env)) {
    console.warn(
      '[W3-TEST-04] WARNING: ALLOW_COVERAGE_SKIP is ignored because REQUIRE_COVERAGE_GATE=1 or CI is set (PRC-M558).',
    );
  }
  const artifactPaths = walkCoverageArtifacts(root);
  const aggregates = artifactPaths.map((p) => loadArtifactAggregate(p));

  const result = evaluateCoverage({ artifactPaths, aggregates, baseline, env, root });

  if (result.skipped) {
    console.warn(
      result.noAffectedTestTasks
        ? '[W3-TEST-04] No affected test tasks executed — no coverage expected, gate satisfied.'
        : '[W3-TEST-04] No coverage artifacts — skipping gate (local mode).',
    );
    return 0;
  }

  // aggregate is null on the fail-closed no-artifacts path. Report the reason
  // instead of dereferencing it and losing the message to a TypeError.
  if (!result.aggregate) {
    for (const e of result.errors) console.error(`[W3-TEST-04] FAIL: ${e}`);
    return 1;
  }

  console.log(
    `[W3-TEST-04] coverage artifacts=${result.artifactCount} lines=${result.aggregate.pct.lines.toFixed(2)}% statements=${result.aggregate.pct.statements.toFixed(2)}% functions=${result.aggregate.pct.functions.toFixed(2)}% branches=${result.aggregate.pct.branches.toFixed(2)}%`,
  );

  if (!result.ok) {
    for (const e of result.errors) console.error(`[W3-TEST-04] FAIL: ${e}`);
    return 1;
  }

  console.log('[W3-TEST-04] OK: coverage artifacts present and above baseline floors');
  return 0;
}

const isDirectRun = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isDirectRun) {
  process.exit(main());
}
