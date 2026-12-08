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
