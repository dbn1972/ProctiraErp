// PRC-L187: alert rules are matched structurally, not by substring.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

import {
  alertRunbookPath,
  checkAlertContract,
  checkAlertRules,
  RUNBOOK_URL_PREFIX,
} from './observability-alert-rules.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const availability = readFileSync(
  resolve(root, 'infra/observability/alerts/availability.yml'),
  'utf8',
);

test('shipped availability rules satisfy the expected names', () => {
  assert.deepEqual(
    checkAlertRules(parse(availability), ['ServiceErrorRateHigh', 'ServiceDown']),
    [],
  );
});

test('commenting out ServiceDown fails the check', () => {
  const lines = availability.split('\n');
  const start = lines.findIndex((l) => /^\s*- alert: ServiceDown\s*$/.test(l));
  assert.ok(start >= 0, 'fixture must contain ServiceDown');
  const indent = lines[start].indexOf('-');
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === '' || lines[end].search(/\S/) > indent))
    end++;
  for (let i = start; i < end; i++) lines[i] = `#${lines[i]}`;
  const commented = lines.join('\n');
  // The name is still in the text — a substring check would have passed.
  assert.ok(commented.includes('ServiceDown'));
  assert.deepEqual(checkAlertRules(parse(commented), ['ServiceDown']), [
    'missing rule ServiceDown',
  ]);
});

test('rules without expr or for fail', () => {
  const doc = {
    groups: [
      {
        rules: [
          { alert: 'A', for: '5m' },
          { alert: 'B', expr: 'up == 0' },
        ],
      },
    ],
  };
  assert.deepEqual(checkAlertRules(doc, ['A', 'B']), [
    'rule A has no expr',
    'rule B has no for duration',
  ]);
});

test('a document without groups fails closed', () => {
  assert.deepEqual(checkAlertRules(null, ['A']), ['rules file has no `groups:` list']);
});

// Prod-readiness Track 3: severity + runbook contract over every shipped rule file.
const alertDir = resolve(root, 'infra/observability/alerts');
const ruleFiles = readdirSync(alertDir)
  .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
  .sort();
const repoFileExists = (repoPath) => existsSync(resolve(root, repoPath));

test('there are rule files to check', () => {
  assert.ok(ruleFiles.length > 0);
});

for (const file of ruleFiles) {
  test(`${file}: every alert has a known severity, summary, description and its own runbook`, () => {
    const doc = parse(readFileSync(resolve(alertDir, file), 'utf8'));
    assert.deepEqual(checkAlertContract(doc, repoFileExists), []);
  });
}

test('every alert runbook has the required sections', () => {
  const sections = ['Meaning', 'Impact', 'Diagnosis', 'Mitigation', 'Escalation', 'Related'];
  const names = ruleFiles.flatMap((file) =>
    parse(readFileSync(resolve(alertDir, file), 'utf8'))
      .groups.flatMap((g) => g.rules ?? [])
      .filter((r) => typeof r.alert === 'string')
      .map((r) => r.alert),
  );
  assert.ok(names.length > 0);
  const missing = [];
  for (const name of names) {
    const path = resolve(root, alertRunbookPath(name));
    if (!existsSync(path)) {
      missing.push(`${name}: no runbook`);
      continue;
    }
    const text = readFileSync(path, 'utf8');
    for (const s of sections) {
      if (!new RegExp(`^## ${s}\\b`, 'm').test(text)) missing.push(`${name}: no "## ${s}"`);
    }
  }
  assert.deepEqual(missing, []);
});

const goodAlert = () => ({
  alert: 'Good',
  expr: 'up == 0',
  for: '5m',
  labels: { severity: 'warning' },
  annotations: {
    summary: 's',
    description: 'd',
    runbook_url: `${RUNBOOK_URL_PREFIX}Good.md`,
  },
});
const oneRule = (rule) => ({ groups: [{ name: 'g', rules: [rule] }] });

test('contract accepts a complete alert and ignores recording rules', () => {
  const doc = { groups: [{ name: 'g', rules: [{ record: 'x:y', expr: 'up' }, goodAlert()] }] };
  assert.deepEqual(
    checkAlertContract(doc, () => true),
    [],
  );
});

test('contract rejects an unknown or missing severity', () => {
  const bad = goodAlert();
  bad.labels.severity = 'page';
  assert.deepEqual(
    checkAlertContract(oneRule(bad), () => true),
    ['alert Good severity "page" is not one of critical|warning|info'],
  );
  const none = goodAlert();
  delete none.labels;
  assert.deepEqual(
    checkAlertContract(oneRule(none), () => true),
    ['alert Good severity undefined is not one of critical|warning|info'],
  );
});

test('contract rejects the old runbooks.proctira.org host and another alert’s runbook', () => {
  const old = goodAlert();
  old.annotations.runbook_url = 'https://runbooks.proctira.org/services/api-gateway.md#x';
  assert.equal(checkAlertContract(oneRule(old), () => true).length, 1);
  const other = goodAlert();
  other.annotations.runbook_url = `${RUNBOOK_URL_PREFIX}Other.md`;
  assert.match(checkAlertContract(oneRule(other), () => true)[0], /must be .*\/Good\.md$/);
});

test('contract rejects a missing runbook file, summary or description', () => {
  assert.deepEqual(
    checkAlertContract(oneRule(goodAlert()), () => false),
    ['alert Good has no runbook at docs/runbooks/alerts/Good.md'],
  );
  const bare = goodAlert();
  bare.annotations.summary = ' ';
  delete bare.annotations.description;
  assert.deepEqual(
    checkAlertContract(oneRule(bare), () => true),
    ['alert Good has no summary', 'alert Good has no description'],
  );
});

test('contract fails closed without groups', () => {
  assert.deepEqual(
    checkAlertContract({}, () => true),
    ['rules file has no `groups:` list'],
  );
});
