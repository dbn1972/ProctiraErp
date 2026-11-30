import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXTRA_NAMES,
  INVENTORY,
  alertmanagerNames,
  chartKeyNames,
  checkInventory,
  platformDrDefaults,
  requiredNames,
  workflowNames,
} from './check-secrets-inventory.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../..');
const script = join(here, 'check-secrets-inventory.mjs');

test('collects chart, workflow, DR and alerting names', () => {
  const chart = chartKeyNames({
    externalSecret: {
      serviceKeys: { 'api-gateway': ['JWT_SECRET'], web: [] },
      optionalServiceKeys: { 'api-gateway': ['MSG91_AUTH_KEY'] },
    },
  });
  assert.deepEqual([...chart].sort(), ['JWT_SECRET', 'MSG91_AUTH_KEY']);
  const wf = workflowNames(
    'a: ${{ secrets.KUBECONFIG }} ${{ vars.IMAGE_NAMESPACE }} ${{ secrets.GITHUB_TOKEN }} ${{ vars.EXTERNAL_SECRET_STORE }}',
  );
  // Plain vars (IMAGE_NAMESPACE) are not required; secret-adjacent vars are.
  assert.deepEqual([...wf].sort(), ['EXTERNAL_SECRET_STORE', 'KUBECONFIG']);
  assert.deepEqual(
    platformDrDefaults({
      dr: {
        databaseUrlSecretKey: 'BACKUP_DATABASE_URL',
        backup: { encrypt: { secretKey: 'BACKUP_AGE_RECIPIENT' } },
        phiRetention: { databaseUrlSecretKey: 'PHI_RETENTION_DATABASE_URL' },
      },
    }),
    ['BACKUP_DATABASE_URL', 'BACKUP_AGE_RECIPIENT', 'PHI_RETENTION_DATABASE_URL'],
  );
  assert.deepEqual(
    [
      ...alertmanagerNames(
        ': "${ALERT_EMAIL_TO:?x}" ${ROUTE_CRITICAL_RECEIVER} ${SLACK_WEBHOOK_URL:-}',
      ),
    ],
    ['ALERT_EMAIL_TO', 'SLACK_WEBHOOK_URL'],
  );
});

test('fails when a name is missing from the inventory', () => {
  const errors = checkInventory(
    '| `JWT_SECRET` | required |',
    new Set(['JWT_SECRET', 'MSG91_AUTH_KEY']),
  );
  assert.deepEqual(errors, [`${INVENTORY} does not list \`MSG91_AUTH_KEY\``]);
});

test('fails on value-shaped content (assignment or PEM key)', () => {
  const doc = [
    '| `JWT_SECRET` | required |',
    // Built at run time so secret scanners do not flag the fixture itself.
    ['JWT_SECRET', 'x'.repeat(24)].join('='),
    '-----BEGIN PRIVATE KEY-----',
  ].join('\n');
  const errors = checkInventory(doc, new Set(['JWT_SECRET']));
  assert.equal(errors.length, 2, errors.join('\n'));
  assert.match(errors[0], /:2 looks like a secret value/);
  assert.match(errors[1], /:3 looks like a secret value \(PEM private key header\)/);
  // Short assignments and plain prose pass.
  assert.deepEqual(checkInventory('`A` set `X=1` then restart', new Set(['A'])), []);
});

test('every required name of the repository is listed and the doc has no values', async () => {
  const names = await requiredNames(repoRoot);
  for (const n of [
    'MSG91_AUTH_KEY',
    'FCM_PRIVATE_KEY',
    'MIGRATOR_DATABASE_URL',
    'BACKUP_DATABASE_URL',
    'PAGERDUTY_INTEGRATION_KEY',
    'EXTERNAL_SECRET_STORE',
    ...EXTRA_NAMES,
  ]) {
    assert.ok(names.has(n), `expected ${n} among the required names`);
  }
  const doc = readFileSync(join(repoRoot, INVENTORY), 'utf8');
  assert.deepEqual(checkInventory(doc, names), []);
  execFileSync('node', [script, '--root', repoRoot], { stdio: 'pipe' });
});
