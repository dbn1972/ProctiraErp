#!/usr/bin/env node
/**
 * PRC-L309 — repository-wide Prettier debt ratchet.
 *
 * PR CI runs `prettier --check` only on the files a change touches (ci.yml
 * "Check formatting (full change range)"), so formatting debt in untouched
 * files is never enforced and can grow through Prettier or config upgrades.
 * This ratchet checks every git-tracked file of the PR step's extensions (same
 * exclusions) and compares the unformatted set with
 * tools/scripts/format-ratchet-baseline.json:
 *   --check           fail when a file outside the baseline is unformatted
 *                     (or Prettier cannot parse it); print files that improved
 *   --write-baseline  write the current set; when a baseline already exists
 *                     it refuses to add files, so the baseline only shrinks
 *
 * Runs nightly from .github/workflows/lint-ratchet.yml next to the ESLint
 * ratchet (lint-ratchet.mjs).
 *
 * Usage: node tools/scripts/format-ratchet.mjs --check | --write-baseline
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const BASELINE_REL = 'tools/scripts/format-ratchet-baseline.json';
// Same extensions and exclusions as the ci.yml PR "Check formatting" step.
const PATTERNS = [
  '*.ts',
  '*.tsx',
  '*.mts',
  '*.cts',
  '*.js',
  '*.jsx',
  '*.mjs',
  '*.cjs',
  '*.json',
  '*.md',
  '*.yaml',
  '*.yml',
];
export const EXCLUDE_RE = /(^|\/)(dist|\.next|coverage|node_modules|%5F%5Ftests)\//;
const BATCH_SIZE = Number(process.env.FORMAT_RATCHET_BATCH_SIZE || 500);
/**
 * Pure comparison of unformatted file sets.
 * @param {string[]} baseline
 * @param {string[]} current
 */
export function compareFiles(baseline, current) {
  const before = new Set(baseline);
  const after = new Set(current);
  const sort = (a, b) => a.localeCompare(b);
  return {
    regressions: current.filter((f) => !before.has(f)).sort(sort),
    improvements: baseline.filter((f) => !after.has(f)).sort(sort),
  };
}
/**
 * Unformatted files from one `prettier --list-different` run. Prettier lists
 * unformatted files on stdout and reports files it cannot parse as
 * `[error] <file>: <message>` on stderr; both count as not formatted.
 * @param {string} stdout
 * @param {string} stderr
 * @param {string[]} batch repo-relative files given to Prettier
 */
export function unformattedFromOutput(stdout, stderr, batch) {
  const inBatch = new Set(batch);
  const out = new Set();
  for (const line of String(stdout ?? '').split('\n')) {
    const file = line.trim();
    if (file && inBatch.has(file)) out.add(file);
  }
  for (const line of String(stderr ?? '').split('\n')) {
    const m = /^\[error\] (.+?): /.exec(line.trim());
    if (m && inBatch.has(m[1])) out.add(m[1]);
  }
  return [...out];
}
function listFiles() {
  return execFileSync('git', ['ls-files', '--', ...PATTERNS], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !EXCLUDE_RE.test(f) && existsSync(join(ROOT, f)));
}
function checkAll(files) {
  const unformatted = [];
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    console.error(`format-ratchet: Prettier batch ${i / BATCH_SIZE + 1} (${batch.length} files)`);
    const r = spawnSync('pnpm', ['exec', 'prettier', '--list-different', '--', ...batch], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    // 0: all formatted; 1: some unformatted; 2: some could not be parsed.
    if (r.status !== 0 && r.status !== 1 && r.status !== 2) {
      throw new Error(
        `prettier exited ${r.status}: ${(r.stderr || String(r.error)).slice(0, 2000)}`,
      );
    }
    const found = unformattedFromOutput(r.stdout, r.stderr, batch);
    if (r.status === 2 && found.length === 0) {
      throw new Error(
        `prettier exited 2 without naming a file: ${(r.stderr || '').slice(0, 2000)}`,
      );
    }
    unformatted.push(...found);
  }
  return unformatted.sort((a, b) => a.localeCompare(b));
}
function readBaseline() {
  const path = join(ROOT, BASELINE_REL);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')).files ?? [];
}
function main(argv) {
  const mode = argv.includes('--write-baseline')
    ? 'write'
    : argv.includes('--check')
      ? 'check'
      : null;
  if (!mode) {
    console.error('usage: node tools/scripts/format-ratchet.mjs --check | --write-baseline');
    return 2;
  }
  const baseline = readBaseline();
  if (mode === 'check' && baseline === null) {
    console.error(`format-ratchet: FAIL — ${BASELINE_REL} is missing`);
    return 1;
  }
  const files = listFiles();
  const current = checkAll(files);
  const { regressions, improvements } = compareFiles(baseline ?? [], current);
  if (mode === 'write') {
    if (baseline !== null && regressions.length > 0) {
      console.error('format-ratchet: refusing to record formatting debt growth in the baseline:');
      for (const f of regressions) console.error(`  ${f}`);
      return 1;
    }
    const doc = {
      $comment:
        'PRC-L309: git-tracked files (ci.yml PR Prettier extensions and exclusions) that are not Prettier-formatted. Generated by `node tools/scripts/format-ratchet.mjs --write-baseline`; may only shrink.',
      totalFiles: current.length,
      files: current,
    };
    writeFileSync(join(ROOT, BASELINE_REL), `${JSON.stringify(doc, null, 2)}\n`);
    console.log(
      `format-ratchet: baseline written (${files.length} files checked, ${current.length} unformatted)`,
    );
    return 0;
  }
  for (const f of improvements) console.log(`improved: ${f} is now formatted`);
  if (regressions.length > 0) {
    console.error('format-ratchet: FAIL — files outside the baseline are not Prettier-formatted:');
    for (const f of regressions) console.error(`  ${f}`);
    console.error('Run `pnpm exec prettier --write <file>` on them.');
    return 1;
  }
  console.log(
    `format-ratchet: PASS (${files.length} files checked, ${current.length} unformatted, none outside the baseline)`,
  );
  return 0;
}
if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`format-ratchet: FAIL — ${err.message}`);
    process.exit(1);
  }
}
