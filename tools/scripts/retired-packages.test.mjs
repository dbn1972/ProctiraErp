#!/usr/bin/env node
/**
 * Topic 15 Option A (owner-approved 2026-10-27): "Retire packages with no consumer
 * (search-index, legacy report engine, plugin-sdk dev tooling)". Findings on
 * retired code close by deletion, so this guard fails if the retired code or a
 * dependency edge to it comes back.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agents',
  '.next',
  'dist',
  'coverage',
  'build',
]);

/** Every workspace package.json (apps, packages, plugins, tools, workers, themes). */
function workspaceManifests(dir = ROOT, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    const manifest = join(full, 'package.json');
    if (existsSync(manifest)) out.push(manifest);
    // Workspace packages sit at most three levels below the root.
    if (relative(ROOT, full).split('/').length < 3) workspaceManifests(full, out);
  }
  return out;
}

function dependsOn(manifestPath, name) {
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
    (field) => pkg[field] && Object.hasOwn(pkg[field], name),
  );
}

test('PRC-L494: @proctira/search-index is retired with no remaining consumer', () => {
  assert.equal(existsSync(join(ROOT, 'packages/shared/search-index/package.json')), false);
  assert.equal(existsSync(join(ROOT, 'packages/shared/search-index/src')), false);
  const consumers = workspaceManifests()
    .filter((m) => dependsOn(m, '@proctira/search-index'))
    .map((m) => relative(ROOT, m));
  assert.deepEqual(consumers, []);
  const tsconfig = readFileSync(join(ROOT, 'tsconfig.base.json'), 'utf8');
  assert.equal(tsconfig.includes('@proctira/search-index'), false);
});

test('PRC-L488: the legacy report engine is retired; only the catalogue plugin remains', () => {
  const src = join(ROOT, 'packages/backend/report/src');
  for (const file of [
    'report-plugin.ts',
    'report-service.ts',
    'routes.ts',
    'in-memory-repository.ts',
    'report-repository.ts',
    'schemas.ts',
    'standalone-server.ts',
  ]) {
    assert.equal(existsSync(join(src, file)), false, `${file} still exists`);
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages/backend/report/package.json'), 'utf8'));
  assert.equal(Object.hasOwn(pkg.exports, './plugin'), false);
  const index = readFileSync(join(src, 'index.ts'), 'utf8');
  for (const legacy of ['reportPlugin', 'ReportService', 'registerReportRoutes']) {
    assert.equal(new RegExp(`export \\{[^}]*\\b${legacy}\\b`).test(index), false, legacy);
  }
  assert.match(index, /export \{ reportCataloguePlugin \}/);
});

/**
 * Owner decisions 2026-11-21 ("accept all"): retired packages are gone from
 * disk, from every workspace manifest and from every tsconfig path map.
 */
const TSCONFIGS = ['tsconfig.base.json', 'apps/web/tsconfig.json'];
function assertRetired(dir, name) {
  for (const part of ['package.json', 'src']) {
    assert.equal(existsSync(join(ROOT, dir, part)), false, `${dir}/${part} still exists`);
  }
  const consumers = workspaceManifests()
    .filter((m) => dependsOn(m, name))
    .map((m) => relative(ROOT, m));
  assert.deepEqual(consumers, [], `${name} still has consumers`);
  for (const file of TSCONFIGS) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.equal(text.includes(dir), false, `${file} still maps ${dir}`);
  }
}

test('PRC-L520: unused UI packages are retired; form-builder is kept (PRC-M637)', () => {
  assertRetired('packages/ui/language-switcher', '@proctira/ui-language-switcher');
  assertRetired('packages/ui/notification-bell', '@proctira/ui-notification-bell');
  assertRetired('packages/ui/motion-gate', '@proctira/ui-motion-gate');
  assert.equal(existsSync(join(ROOT, 'packages/ui/form-builder/package.json')), true);
});

test('PRC-L166 / PRC-L173 / PRC-M387 / PRC-M388: the parked survey package is retired', () => {
  assertRetired('packages/backend/survey', '@proctira/backend-survey');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/survey.md')), false);
});

test('PRC-L450: the parked custom-field package is retired', () => {
  assertRetired('packages/backend/custom-field', '@proctira/backend-custom-field');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/custom-field.md')), false);
});

test('PRC-L457 / PRC-M592: the parked data-warehouse package is retired', () => {
  assertRetired('packages/backend/data-warehouse', '@proctira/backend-data-warehouse');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/data-warehouse.md')), false);
});

test('PRC-L578 / PRC-L478: the parked policy package is retired', () => {
  assertRetired('packages/backend/policy', '@proctira/backend-policy');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/policy.md')), false);
  const codeowners = readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8');
  assert.equal(codeowners.includes('packages/backend/policy/'), false);
});

test('PRC-L166 / PRC-L172 / PRC-L173 / PRC-M392 / PRC-M394 / PRC-M395: the parked theme package is retired', () => {
  assertRetired('packages/backend/theme', '@proctira/backend-theme');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/theme.md')), false);
  // The SDK keeps the token contract and accessibility checks it used.
  for (const file of ['token-schemas.ts', 'accessibility.ts']) {
    assert.equal(existsSync(join(ROOT, 'themes/theme-sdk/src', file)), true, file);
  }
});

test('PRC-M604 / PRC-L478 / PRC-L481 / PRC-L578: the parked plugin package is retired', () => {
  assertRetired('packages/backend/plugin', '@proctira/backend-plugin');
  assert.equal(existsSync(join(ROOT, 'docs/runbooks/plugin.md')), false);
  // The SDK keeps the manifest schema and the extension-point catalogue.
  for (const file of [
    'manifest-schema.ts',
    'built-in-definitions.ts',
    'extension-point-types.ts',
  ]) {
    assert.equal(existsSync(join(ROOT, 'plugins/plugin-sdk/src/platform', file)), true, file);
  }
});
