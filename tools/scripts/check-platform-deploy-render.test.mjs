/**
 * PRC-H062 — render contract for the deploy-platform job (#590 review blocker 2).
 *
 * 1. The violation checker itself: a manifest set shaped like the pre-fix
 *    render (edge Deployments from `proctira/<app>:1.0.0` + an Ingress) must be
 *    rejected, and a workers-only CI-built set must pass.
 * 2. The real `helm template` of tools/scripts/deploy-platform-helm.sh for
 *    staging and production must pass. Helm is required in CI; locally set
 *    HELM to a helm binary or wrapper (fails, never silently skips, under CI).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CI_COORDS,
  ciRepository,
  parseManifests,
  platformRenderViolations,
  renderPlatformDeploy,
  workerRuntimeViolations,
} from './check-platform-deploy-render.mjs';

const coords = CI_COORDS;
const img = (svc) => `${ciRepository(coords.registry, coords.namespace, svc)}:${coords.tag}`;

function deployment(name, image) {
  return {
    kind: 'Deployment',
    metadata: { name: `proctira-platform-${name}`, labels: { 'app.kubernetes.io/name': name } },
    spec: {
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': name } },
        spec: { containers: [{ name, image }] },
      },
    },
  };
}

function cronJob(name, image) {
  return {
    kind: 'CronJob',
    metadata: { name: `proctira-platform-${name}` },
    spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name, image }] } } } } },
  };
}

const workersOnly = () => [
  deployment('etl-worker', img('etl-worker')),
  deployment('exam-document-worker', img('exam-document-worker')),
  cronJob('pg-backup', img('dr-tools')),
  cronJob('phi-retention', img('dr-tools')),
];

test('workers-only CI-built render passes', () => {
  assert.deepEqual(platformRenderViolations(workersOnly(), coords), []);
});

test('pre-fix shaped render (edge apps from Docker Hub + Ingress) is rejected', () => {
  const docs = [
    ...workersOnly(),
    deployment('api-gateway', 'proctira/api-gateway:1.0.0'),
    deployment('web', 'proctira/web:1.0.0'),
    { kind: 'Ingress', metadata: { name: 'proctira-platform' } },
  ];
  const v = platformRenderViolations(docs, coords).join('\n');
  assert.match(v, /api-gateway.*must not render/);
  assert.match(v, /Docker Hub default image proctira\/api-gateway:1\.0\.0/);
  assert.match(v, /kind Ingress must not render/);
});

test('DR CronJob on the chart default image is rejected', () => {
  const docs = workersOnly();
  docs[2] = cronJob('pg-backup', 'proctira/dr-tools:1.0.0');
  assert.match(platformRenderViolations(docs, coords).join('\n'), /pg-backup.*Docker Hub default/);
});

test('worker on the wrong tag is rejected', () => {
  const docs = workersOnly();
  docs[0] = deployment('etl-worker', img('etl-worker').replace(`:${coords.tag}`, ':stale'));
  assert.match(platformRenderViolations(docs, coords).join('\n'), /etl-worker.*must be/);
});

test('worker envFrom of the platform Secret is rejected (BYPASSRLS backup URL)', () => {
  const docs = workersOnly();
  docs[0].spec.template.spec.containers[0].envFrom = [
    { configMapRef: { name: 'proctira-platform-config' } },
    { secretRef: { name: 'ci-platform-secret' } },
  ];
  assert.match(
    platformRenderViolations(docs, coords).join('\n'),
    /etl-worker.*envFrom secretRef mounts the whole platform Secret/,
  );
});

test('kinds outside the workers-only allowlist are rejected', () => {
  const docs = [...workersOnly(), { kind: 'Role', metadata: { name: 'deny-all' } }];
  assert.match(
    platformRenderViolations(docs, coords).join('\n'),
    /Role.*not in the workers-only allowlist/,
  );
});

test('a missing phi-retention CronJob is rejected', () => {
  const docs = workersOnly().filter((d) => !d.metadata.name.endsWith('phi-retention'));
  assert.match(
    platformRenderViolations(docs, coords).join('\n'),
    /DR CronJob phi-retention did not render/,
  );
});

function helmAvailable() {
  try {
    execFileSync(process.env.HELM || 'helm', ['version', '--short'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const haveHelm = helmAvailable();
if (!haveHelm && process.env.CI) {
  throw new Error('helm is required for the platform render contract in CI (PRC-H062)');
}

for (const environment of ['staging', 'production']) {
  test(
    `real deploy-platform render [${environment}] is workers + DR only`,
    { skip: !haveHelm },
    () => {
      const docs = parseManifests(renderPlatformDeploy({ environment, ...coords }));
      assert.deepEqual(platformRenderViolations(docs, coords), []);
      const kinds = new Set(docs.map((d) => d.kind));
      assert.ok(!kinds.has('Ingress'), 'no Ingress');
      assert.ok(kinds.has('CronJob'), 'DR CronJobs still render');
    },
  );

  // PRT-T02-1/2/4: the T2 prod-like install (kind, values-<env> + workers-only)
  // failed `helm upgrade --atomic` because etl-worker had no JWT_SECRET and the
  // exam-document-worker no RABBITMQ_EXCHANGE; etl-worker was never scraped.
  test(
    `real deploy-platform render [${environment}] workers can start and be scraped (PRT-T02-1/2/4)`,
    { skip: !haveHelm },
    () => {
      const docs = parseManifests(renderPlatformDeploy({ environment, ...coords }));
      assert.deepEqual(
        workerRuntimeViolations(docs, { secret: coords.secret, requireMetricsBearer: true }),
        [],
      );
      const np = docs.find((d) => d.kind === 'NetworkPolicy');
      const scrape = (np?.spec?.ingress ?? []).find((rule) =>
        (rule.from ?? []).some(
          (p) =>
            p?.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === 'monitoring',
        ),
      );
      assert.ok(scrape, 'NetworkPolicy admits the monitoring namespace Prometheus');
      assert.deepEqual(scrape.ports, [{ protocol: 'TCP', port: 3010 }]);
      assert.deepEqual(scrape.from[0].podSelector, {
        matchLabels: { 'app.kubernetes.io/name': 'prometheus' },
      });
    },
  );
}

test('workerRuntimeViolations rejects the pre-fix worker env (PRT-T02-1/2/4)', () => {
  const docs = workersOnly();
  docs[0].spec.template.spec.containers[0].env = [
    { name: 'JWT_SECRET', value: 'plaintext' },
    { name: 'METRICS_BEARER_TOKEN', value: 'plaintext' },
  ];
  docs[1].spec.template.spec.containers[0].env = [{ name: 'QUEUE_BACKEND', value: 'rabbitmq' }];
  docs[1].spec.template.metadata.annotations = { 'prometheus.io/scrape': 'true' };
  const v = workerRuntimeViolations(docs, { requireMetricsBearer: true }).join('\n');
  assert.match(v, /etl-worker: JWT_SECRET must be a required secretKeyRef/);
  assert.match(v, /etl-worker: JWT_SECRET must not be a plaintext value/);
  assert.match(v, /etl-worker: JWT_SECRET_PREVIOUS \(rotation\) must be a secretKeyRef/);
  assert.match(v, /etl-worker: pod lacks prometheus.io\/scrape/);
  assert.match(v, /etl-worker: METRICS_BEARER_TOKEN must not be a plaintext value/);
  assert.match(v, /etl-worker: METRICS_BEARER_TOKEN must come from a Secret/);
  assert.match(v, /exam-document-worker: serves no \/metrics/);
  assert.match(v, /exam-document-worker: QUEUE_BACKEND=rabbitmq without RABBITMQ_EXCHANGE/);
});

test(
  'ExternalSecret copies the etl-worker JWT keys from the secrets manager (PRT-T02-1)',
  { skip: !haveHelm },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'prt-t02-1-'));
    try {
      const file = join(dir, 'eso.yaml');
      writeFileSync(
        file,
        [
          'secrets:',
          '  externalSecret:',
          '    enabled: true',
          '    remoteKey: proctira/production/platform',
          '    secretStoreRef:',
          '      name: proctira-production',
          '',
        ].join('\n'),
      );
      const docs = parseManifests(
        renderPlatformDeploy({
          environment: 'production',
          ...coords,
          extraEnv: { PLATFORM_EXTRA_VALUES_FILES: file },
        }),
      );
      const es = docs.find((d) => d.kind === 'ExternalSecret');
      const keys = (es?.spec?.data ?? []).map((x) => x.secretKey);
      for (const k of ['JWT_SECRET', 'JWT_SECRET_PREVIOUS']) {
        assert.ok(keys.includes(k), `ExternalSecret copies ${k}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// PRC-M255: deploy.yml passes the cosign-verified digests; every worker and DR
// container then runs repository@digest. An upgrade without them is refused.
const DIGESTS = {
  ETL_WORKER_DIGEST: `sha256:${'1'.repeat(64)}`,
  EXAM_WORKER_DIGEST: `sha256:${'2'.repeat(64)}`,
  DR_TOOLS_DIGEST: `sha256:${'3'.repeat(64)}`,
};
const imagesOf = (d) =>
  (d.kind === 'CronJob'
    ? d.spec.jobTemplate.spec.template.spec.containers
    : (d.spec?.template?.spec?.containers ?? [])
  ).map((c) => c.image);
test(
  'real deploy-platform render with digests runs every worker / DR image by digest (PRC-M255)',
  { skip: !haveHelm },
  () => {
    const docs = parseManifests(
      renderPlatformDeploy({ environment: 'production', ...coords, digests: DIGESTS }),
    );
    const want = {
      'etl-worker': `${ciRepository(coords.registry, coords.namespace, 'etl-worker')}@${DIGESTS.ETL_WORKER_DIGEST}`,
      'exam-document-worker': `${ciRepository(coords.registry, coords.namespace, 'exam-document-worker')}@${DIGESTS.EXAM_WORKER_DIGEST}`,
      'dr-tools': `${ciRepository(coords.registry, coords.namespace, 'dr-tools')}@${DIGESTS.DR_TOOLS_DIGEST}`,
    };
    const seen = new Set();
    for (const d of docs.filter((x) => x.kind === 'Deployment' || x.kind === 'CronJob')) {
      for (const image of imagesOf(d)) {
        assert.ok(Object.values(want).includes(image), `${d.kind}/${d.metadata.name}: ${image}`);
        seen.add(image);
      }
    }
    assert.deepEqual([...seen].sort(), Object.values(want).sort());
  },
);
test('a malformed digest fails the render (PRC-M255)', { skip: !haveHelm }, () => {
  assert.throws(() =>
    renderPlatformDeploy({
      environment: 'staging',
      ...coords,
      digests: { ...DIGESTS, DR_TOOLS_DIGEST: 'sha256:abc' },
    }),
  );
});
test('deploy-platform-helm.sh upgrade refuses to run without the verified digests (PRC-M255)', () => {
  const run = (extra) =>
    spawnSync(
      'bash',
      [fileURLToPath(new URL('./deploy-platform-helm.sh', import.meta.url)), 'upgrade'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ENVIRONMENT: 'production',
          IMAGE_TAG: coords.tag,
          PLATFORM_EXISTING_SECRET: coords.secret,
          REGISTRY: coords.registry,
          IMAGE_NAMESPACE: coords.namespace,
          HELM: 'false',
          DRY_RUN: '0',
          ...extra,
        },
      },
    );
  const missing = run({
    DR_TOOLS_DIGEST: '',
    ETL_WORKER_DIGEST: DIGESTS.ETL_WORKER_DIGEST,
    EXAM_WORKER_DIGEST: DIGESTS.EXAM_WORKER_DIGEST,
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /DR_TOOLS_DIGEST must be set for upgrade \(PRC-M255/);
  const plan = run({ ...DIGESTS, DRY_RUN: '1' });
  assert.equal(plan.status, 0, plan.stderr);
  for (const [key, v] of [
    ['etlWorker', 'ETL_WORKER_DIGEST'],
    ['examDocumentWorker', 'EXAM_WORKER_DIGEST'],
    ['dr', 'DR_TOOLS_DIGEST'],
  ]) {
    assert.ok(plan.stdout.includes(`${key}.image.digest=${DIGESTS[v]}`), `${key} digest in argv`);
  }
});
test('ExternalSecret / ClusterSecretStore from the secrets switches are allowlisted (PR (a) cross-finding)', async () => {
  const { ALLOWED_KINDS } = await import('./check-platform-deploy-render.mjs');
  assert.ok(ALLOWED_KINDS.has('ExternalSecret'));
  assert.ok(ALLOWED_KINDS.has('ClusterSecretStore'));
  assert.ok(!ALLOWED_KINDS.has('Secret'), 'a raw Secret (values) must still not render');
});
