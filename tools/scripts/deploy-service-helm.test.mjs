#!/usr/bin/env node
/**
 * Prod-readiness c1 — tools/scripts/deploy-service-helm.sh argv in DRY_RUN mode
 * for deploy, rollback-by-tag and rollback-by-revision, plus the rollback.yml
 * wiring that the old inline command got wrong (no externalSecret flags, so the
 * ExternalSecret and its Secret were pruned on an image-tag rollback).
 *
 * Run with: node --test tools/scripts/deploy-service-helm.test.mjs
 * Failing-first: ROLLBACK_WORKFLOW=<old rollback.yml> runs the wiring test
 * against another copy of the workflow.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execLines } from './check-deploy-workflow-contract.mjs';
import { loadWorkflow } from './check-workflow-step-contracts.mjs';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(ROOT, 'tools/scripts/deploy-service-helm.sh');
const DIGEST = `sha256:${'a'.repeat(64)}`;
const BASE_ENV = {
  PATH: process.env.PATH,
  DRY_RUN: '1',
  ENVIRONMENT: 'production',
  IMAGE_REPOSITORY: 'ghcr.io/dbn1972/proctira/api-gateway',
  IMAGE_TAG: 'abc1234-20261129120000',
  EXTERNAL_SECRET_STORE: 'proctira-aws-sm',
};
function run(args, env = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...BASE_ENV, ...env },
  });
  const lines = res.stdout.split('\n').filter(Boolean);
  return { status: res.status, stderr: res.stderr, argv: lines.slice(1) };
}
/** True when `flag value` (or `flag=value` for --set) appears in argv. */
const hasPair = (argv, flag, value) => argv.some((a, i) => a === flag && argv[i + 1] === value);
function assertExternalSecretFlags(argv) {
  assert.ok(hasPair(argv, '--set', 'externalSecret.enabled=true'), argv.join(' '));
  assert.ok(
    hasPair(argv, '--set-string', 'externalSecret.secretStoreRef.name=proctira-aws-sm'),
    'secret store',
  );
  assert.ok(
    hasPair(argv, '--set-string', 'externalSecret.sharedRemoteKey=proctira/production/shared'),
    'shared remote key',
  );
}
test('deploy: helm upgrade --install --atomic --wait with ExternalSecret flags and digest', () => {
  const { status, argv, stderr } = run(['upgrade', 'api-gateway'], { IMAGE_DIGEST: DIGEST });
  assert.equal(status, 0, stderr);
  assert.deepEqual(argv.slice(0, 5), [
    'helm',
    'upgrade',
    '--install',
    'proctira-api-gateway',
    './infrastructure/helm/proctira-service',
  ]);
  assert.ok(
    argv.includes('--atomic') && argv.includes('--wait') && argv.includes('--create-namespace'),
  );
  assert.ok(hasPair(argv, '--namespace', 'proctira-production'));
  assert.ok(hasPair(argv, '--timeout', '300s'));
  assert.ok(hasPair(argv, '--set', 'image.repository=ghcr.io/dbn1972/proctira/api-gateway'));
  assert.ok(hasPair(argv, '--set', 'image.tag=abc1234-20261129120000'));
  assert.ok(hasPair(argv, '--set-string', `image.digest=${DIGEST}`));
  assert.ok(hasPair(argv, '--set', 'service.name=api-gateway'));
  assert.ok(
    hasPair(argv, '--values', './infrastructure/helm/proctira-service/values-production.yaml'),
  );
  assertExternalSecretFlags(argv);
});
test('rollback by image tag: same release shape, ExternalSecret kept, no digest when unset', () => {
  const { status, argv, stderr } = run(['upgrade', 'web'], {
    IMAGE_REPOSITORY: 'ghcr.io/dbn1972/proctira/web',
    IMAGE_TAG: 'prev1234-20261101000000',
  });
  assert.equal(status, 0, stderr);
  assert.equal(argv[3], 'proctira-web');
  assertExternalSecretFlags(argv);
  assert.ok(argv.includes('--atomic'));
  assert.ok(!argv.some((a) => a.startsWith('image.digest=')));
});
test('rollback by revision: helm rollback <release> <rev> --wait', () => {
  const { status, argv, stderr } = run(['rollback', 'api-gateway'], {
    REVISION: '7',
    IMAGE_REPOSITORY: '',
    IMAGE_TAG: '',
    EXTERNAL_SECRET_STORE: '',
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(argv, [
    'helm',
    'rollback',
    'proctira-api-gateway',
    '7',
    '--namespace',
    'proctira-production',
    '--wait',
    '--timeout',
    '300s',
  ]);
  assert.equal(run(['rollback', 'web']).argv[3], '0', 'default revision is the previous one');
});
test('template mode renders the same value arguments plus extra rehearsal values', () => {
  const { status, argv, stderr } = run(['template', 'api-gateway'], {
    EXTRA_VALUES_FILES: 'infrastructure/helm/proctira-service/values.yaml',
    NAMESPACE: 'proctira-production',
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(argv.slice(0, 2), ['helm', 'template']);
  const values = argv.flatMap((a, i) => (a === '--values' ? [argv[i + 1]] : []));
  assert.deepEqual(values, [
    './infrastructure/helm/proctira-service/values-production.yaml',
    'infrastructure/helm/proctira-service/values.yaml',
  ]);
  assertExternalSecretFlags(argv);
});
test('fails closed: missing store, platform images, bad digest/revision/environment', () => {
  const cases = [
    [
      ['upgrade', 'api-gateway'],
      { EXTERNAL_SECRET_STORE: '' },
      /EXTERNAL_SECRET_STORE must be set/,
    ],
    [['upgrade', 'etl-worker'], {}, /proctira-platform release/],
    [['rollback', 'dr-tools'], {}, /proctira-platform release/],
    [['upgrade', 'api-gateway'], { IMAGE_DIGEST: 'sha256:xyz' }, /IMAGE_DIGEST must be/],
    [['rollback', 'web'], { REVISION: '1;rm' }, /REVISION must be/],
    [['upgrade', 'web'], { ENVIRONMENT: 'dev' }, /staging or production/],
    [['upgrade', 'web'], { IMAGE_TAG: 'a b' }, /invalid IMAGE_TAG/],
    [['upgrade', 'web'], { EXTRA_VALUES_FILES: '/nonexistent.yaml' }, /not found/],
    [['delete', 'web'], {}, /usage/],
  ];
  for (const [args, env, re] of cases) {
    const res = run(args, env);
    assert.notEqual(res.status, 0, `${args.join(' ')} ${JSON.stringify(env)} must fail`);
    assert.match(res.stderr, re);
  }
});
const rollbackPath = resolve(
  process.env.ROLLBACK_WORKFLOW ?? join(ROOT, '.github/workflows/rollback.yml'),
);
const deployPath = resolve(
  process.env.DEPLOY_WORKFLOW ?? join(ROOT, '.github/workflows/deploy.yml'),
);
const commands = (wf) =>
  Object.values(wf.jobs)
    .flatMap((j) => j.steps ?? [])
    .flatMap((s) => execLines(s.run))
    .filter((l) => !/^echo\b/.test(l));
test('rollback.yml image-tag rollback keeps externalSecret.enabled=true (via the shared script)', () => {
  const lines = commands(loadWorkflow(readFileSync(rollbackPath, 'utf8'), rollbackPath));
  const inline = lines.filter((l) => /(^|\s)helm\s+(upgrade|rollback)\b/.test(l));
  assert.deepEqual(inline, [], 'no inline helm upgrade/rollback in rollback.yml');
  assert.ok(
    lines.some((l) => l.includes('bash tools/scripts/deploy-service-helm.sh upgrade')),
    'image-tag rollback must call deploy-service-helm.sh upgrade (which always passes externalSecret.enabled=true)',
  );
  assert.ok(lines.some((l) => l.includes('bash tools/scripts/deploy-service-helm.sh rollback')));
  assert.ok(lines.some((l) => l.includes('bash tools/scripts/deploy-platform-helm.sh rollback')));
});
test('deploy.yml deploy job calls the same script', () => {
  const wf = loadWorkflow(readFileSync(deployPath, 'utf8'), deployPath);
  const lines = (wf.jobs.deploy.steps ?? []).flatMap((s) => execLines(s.run));
  assert.ok(lines.some((l) => l.includes('bash tools/scripts/deploy-service-helm.sh upgrade')));
  assert.ok(!lines.some((l) => /(^|\s)helm\s+upgrade\b/.test(l)));
});
test('deploy-platform-helm.sh rollback prints helm rollback proctira-platform', () => {
  const res = spawnSync('bash', [join(ROOT, 'tools/scripts/deploy-platform-helm.sh'), 'rollback'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, DRY_RUN: '1', ENVIRONMENT: 'staging', REVISION: '3' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(res.stdout.split('\n').filter(Boolean).slice(1), [
    'helm',
    'rollback',
    'proctira-platform',
    '3',
    '--namespace',
    'proctira-staging',
    '--wait',
    '--timeout',
    '600s',
  ]);
});
