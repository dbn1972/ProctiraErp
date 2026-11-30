#!/usr/bin/env node
/**
 * Unit tests for the same-SHA CI gate (W1-OPS-23).
 * Run with: node --test tools/scripts/require-same-sha-ci.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluateSameShaCi, evaluateWithWait, main } from './require-same-sha-ci.mjs';

test('fail closed when no proof exists (missing)', () => {
  const report = evaluateSameShaCi({ workflowRuns: [], checkRuns: [] });
  assert.equal(report.ok, false);
  assert.match(report.failures[0].reason, /missing/);
});

test('pass via successful CI workflow_run on same SHA', () => {
  const report = evaluateSameShaCi({
    workflowRuns: [
      { id: 1, name: 'CI', status: 'completed', conclusion: 'failure' },
      { id: 2, name: 'CI', status: 'completed', conclusion: 'success' },
    ],
  });
  assert.equal(report.ok, true);
  assert.equal(report.source, 'workflow_run');
  assert.equal(report.evidence[0].id, 2);
});

test('ignore non-CI workflows even when successful', () => {
  const report = evaluateSameShaCi({
    workflowRuns: [{ id: 9, name: 'Release', status: 'completed', conclusion: 'success' }],
  });
  assert.equal(report.ok, false);
});

test('fail closed when CI only failed/cancelled/in-progress', () => {
  const report = evaluateSameShaCi({
    workflowRuns: [
      { id: 1, name: 'CI', status: 'completed', conclusion: 'failure' },
      { id: 2, name: 'CI', status: 'completed', conclusion: 'cancelled' },
      { id: 3, name: 'CI', status: 'in_progress', conclusion: null },
    ],
  });
  assert.equal(report.ok, false);
  assert.match(report.failures[0].reason, /none concluded success/);
});

test('pass via CI Aggregate check_run when workflow_runs absent', () => {
  const report = evaluateSameShaCi({
    workflowRuns: [],
    checkRuns: [
      { id: 10, name: 'Lint', status: 'completed', conclusion: 'success' },
      {
        id: 11,
        name: 'CI Aggregate (Required)',
        status: 'completed',
        conclusion: 'success',
      },
    ],
  });
  assert.equal(report.ok, true);
  assert.equal(report.source, 'check_run');
  assert.equal(report.evidence[0].id, 11);
});

test('lint-only green checks do not satisfy the gate', () => {
  const report = evaluateSameShaCi({
    workflowRuns: [],
    checkRuns: [
      { id: 10, name: 'Lint', status: 'completed', conclusion: 'success' },
      { id: 11, name: 'Unit Tests', status: 'completed', conclusion: 'success' },
    ],
  });
  assert.equal(report.ok, false);
});

// PRC-L307: Deploy also requires the Supply Chain push run for the SHA.
const SUPPLY = { workflowName: 'Supply Chain', event: 'push' };
test('supply chain: success on a push run passes; other events or names do not', () => {
  assert.equal(
    evaluateSameShaCi({
      ...SUPPLY,
      workflowRuns: [
        { id: 1, name: 'Supply Chain', event: 'push', status: 'completed', conclusion: 'success' },
      ],
    }).ok,
    true,
  );
  const prOnly = evaluateSameShaCi({
    ...SUPPLY,
    workflowRuns: [
      {
        id: 2,
        name: 'Supply Chain',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
      },
      { id: 3, name: 'CI', event: 'push', status: 'completed', conclusion: 'success' },
    ],
  });
  assert.equal(prOnly.ok, false);
  assert.match(prOnly.failures[0].reason, /missing/);
});
test('supply chain: a red push run fails closed', () => {
  const report = evaluateSameShaCi({
    ...SUPPLY,
    workflowRuns: [
      { id: 4, name: 'Supply Chain', event: 'push', status: 'completed', conclusion: 'failure' },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.pending, false);
});
test('wait: polls while the run is in progress, then passes when it succeeds', async () => {
  const states = [
    { status: 'in_progress', conclusion: null },
    { status: 'queued', conclusion: null },
    { status: 'completed', conclusion: 'success' },
  ];
  let calls = 0;
  let clock = 0;
  const report = await evaluateWithWait({
    fetch: () => ({
      ...SUPPLY,
      workflowRuns: [{ id: 5, name: 'Supply Chain', event: 'push', ...states[calls++] }],
    }),
    waitSeconds: 600,
    pollSeconds: 30,
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(report.ok, true);
  assert.equal(calls, 3);
});
test('wait: times out and fails closed while still in progress', async () => {
  let clock = 0;
  let calls = 0;
  const report = await evaluateWithWait({
    fetch: () => {
      calls += 1;
      return {
        ...SUPPLY,
        workflowRuns: [
          { id: 6, name: 'Supply Chain', event: 'push', status: 'in_progress', conclusion: null },
        ],
      };
    },
    waitSeconds: 60,
    pollSeconds: 30,
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  assert.equal(report.ok, false);
  assert.equal(report.pending, true);
  assert.equal(calls, 3);
});
test('CLI refuses a malformed workflow file or wait value', async () => {
  assert.equal(await main(['--sha', 'a'.repeat(40), '--workflow-file', '../x']), 1);
  assert.equal(await main(['--sha', 'a'.repeat(40), '--wait-seconds', '-1']), 1);
});
