#!/usr/bin/env node
/**
 * Prod-readiness c12 — unit tests for check-runbook-commands.mjs.
 * Run with: node --test tools/scripts/check-runbook-commands.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkRunbookCommands, extractReferences, parsePnpm } from './check-runbook-commands.mjs';

test('extracts script paths, pnpm scripts, filtered scripts and workflows', () => {
  const refs = extractReferences(
    [
      'Run `bash tools/scripts/pg-backup.sh` then `node tools/scripts/check-force-rls.mjs --live`.',
      '```bash',
      'DATABASE_URL=x ./tools/scripts/deploy-rollback-check.sh',
      'pnpm check:migration-timeouts && pnpm run check:restore-drill',
      'pnpm -s check:observability',
      'pnpm --filter @proctira/migrations run migrate:all',
      'pnpm --filter @proctira/database exec prisma migrate status',
      'pnpm install --frozen-lockfile',
      'gh workflow run deploy.yml --ref main',
      'gh run list --workflow restore-drill.yml',
      '```',
      'See `.github/workflows/rollback.yml`.',
    ].join('\n'),
  );
  const got = refs.map((r) => `${r.kind}:${r.pkg ? `${r.pkg}#` : ''}${r.value}`);
  assert.deepEqual(got.sort(), [
    'path:tools/scripts/check-force-rls.mjs',
    'path:tools/scripts/deploy-rollback-check.sh',
    'path:tools/scripts/pg-backup.sh',
    'pnpm-filter:@proctira/migrations#migrate:all',
    'pnpm:check:migration-timeouts',
    'pnpm:check:observability',
    'pnpm:check:restore-drill',
    'workflow:.github/workflows/deploy.yml',
    'workflow:.github/workflows/restore-drill.yml',
    'workflow:.github/workflows/rollback.yml',
  ]);
});

test('placeholders are skipped', () => {
  const refs = extractReferences(
    'bash tools/scripts/<name>.sh\npnpm <script>\nnode tools/{{X}}.mjs\nbash tools/scripts/$SCRIPT',
  );
  assert.deepEqual(refs, []);
});

test('parsePnpm handles flags, --filter=, run and builtins', () => {
  assert.deepEqual(parsePnpm(['--filter=@p/x', 'test']), {
    kind: 'pnpm-filter',
    pkg: '@p/x',
    value: 'test',
  });
  assert.deepEqual(parsePnpm(['-F', '@p/x', 'run', 'build']), {
    kind: 'pnpm-filter',
    pkg: '@p/x',
    value: 'build',
  });
  assert.equal(parsePnpm(['exec', 'vitest']), null);
  assert.equal(parsePnpm(['dlx', 'x']), null);
});

function fixture(doc) {
  const root = mkdtempSync(join(tmpdir(), 'runbook-cmds-'));
  mkdirSync(join(root, 'docs/runbooks'), { recursive: true });
  mkdirSync(join(root, 'docs/operations'), { recursive: true });
  mkdirSync(join(root, 'tools/scripts'), { recursive: true });
  mkdirSync(join(root, 'tools/pkg'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'check:a': 'x' } }));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'tools/*'\n");
  writeFileSync(
    join(root, 'tools/pkg/package.json'),
    JSON.stringify({ name: '@p/pkg', scripts: { go: 'x' } }),
  );
  writeFileSync(join(root, 'tools/scripts/ok.sh'), '');
  writeFileSync(join(root, '.github/workflows/deploy.yml'), '');
  writeFileSync(join(root, 'docs/operations/doc.md'), doc);
  return root;
}

test('passes when every reference exists', () => {
  const root = fixture(
    'bash tools/scripts/ok.sh\npnpm check:a\npnpm --filter @p/pkg run go\ngh workflow run deploy.yml',
  );
  try {
    const r = checkRunbookCommands(root);
    assert.deepEqual(r.errors, []);
    assert.equal(r.checked, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails on a missing script path, root script, package, package script or workflow', () => {
  const root = fixture(
    [
      'bash tools/scripts/nope.sh',
      'pnpm check:missing',
      'pnpm --filter @p/none run go',
      'pnpm --filter @p/pkg run stop',
      'gh workflow run gone.yml',
    ].join('\n'),
  );
  try {
    const { errors } = checkRunbookCommands(root);
    assert.equal(errors.length, 5, errors.join('\n'));
    assert.match(errors.join('\n'), /nope\.sh does not exist/);
    assert.match(errors.join('\n'), /"check:missing" is not in the root package\.json/);
    assert.match(errors.join('\n'), /@p\/none does not exist/);
    assert.match(errors.join('\n'), /@p\/pkg has no script "stop"/);
    assert.match(errors.join('\n'), /gone\.yml does not exist/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every runbook and operations document on disk passes', () => {
  assert.deepEqual(checkRunbookCommands().errors, []);
});
