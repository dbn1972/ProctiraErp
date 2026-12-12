#!/usr/bin/env node
/**
 * PRC-L182 — mutation tests for the deploy.yml W1-OPS-15 job-graph contract
 * and the helm/rollback gate honesty fixes.
 * Run with: node --test tools/scripts/check-deploy-workflow-contract.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  deployContractViolations,
  deployReleaseViolations,
  platformScriptViolations,
  PROD_MARKER,
  rollbackReleaseViolations,
  serviceScriptViolations,
} from './check-deploy-workflow-contract.mjs';
import { loadWorkflow } from './check-workflow-step-contracts.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const base = loadWorkflow(read('.github/workflows/deploy.yml'));
const clone = (o) => JSON.parse(JSON.stringify(o));

const gateStep = (wf) =>
  wf.jobs['deploy-secrets-gate'].steps.find((s) => /exit 1/.test(s.run ?? ''));
const prodStep = (wf) => wf.jobs.prepare.steps.find((s) => (s.run ?? '').includes(PROD_MARKER));

test('on-disk deploy.yml satisfies the W1-OPS-15 contract', () => {
  assert.deepEqual(deployContractViolations(base), []);
});

test('deleting or commenting out exit 1 in deploy-secrets-gate fails the check', () => {
  for (const replacement of ['', '# exit 1', 'exit 0']) {
    const wf = clone(base);
    const s = gateStep(wf);
    s.run = s.run.replace(/exit 1\s*$/, replacement);
    assert.match(deployContractViolations(wf).join('\n'), /ends in exit 1/, replacement);
  }
});

test('moving the exit to another job or softening the gate fails the check', () => {
  const mutations = [
    (wf) => {
      wf.jobs['other-job'] = { steps: [gateStep(wf)] };
      wf.jobs['deploy-secrets-gate'].steps = [];
    },
    (wf) => {
      wf.jobs['deploy-secrets-gate'].if = "needs.prepare.result == 'success'";
    },
    (wf) => {
      wf.jobs['deploy-secrets-gate'].needs = [];
    },
    (wf) => {
      gateStep(wf).if = 'false';
    },
    (wf) => {
      gateStep(wf)['continue-on-error'] = true;
    },
    (wf) => {
      delete wf.jobs['deploy-secrets-gate'];
    },
  ];
  mutations.forEach((mutate, i) => {
    const wf = clone(base);
    mutate(wf);
    assert.ok(deployContractViolations(wf).length > 0, `mutation #${i} was not detected`);
  });
});

test('production registry error must be followed by exit 1', () => {
  const wf = clone(base);
  const s = prodStep(wf);
  s.run = s.run.replace(/(W1-OPS-15: Production deploy[^\n]*\n\s*)exit 1/, '$1# exit 1');
  assert.match(deployContractViolations(wf).join('\n'), /followed by exit 1/);
});

test('helm-template-check lints the platform chart fail-closed', () => {
  const src = read('tools/scripts/helm-template-check.sh');
  assert.match(src, /^helm lint "\$\{PLATFORM_CHART\}"\s*$/m);
  assert.doesNotMatch(src, /helm lint[^\n]*\|\|\s*true/);
});

test('deploy-rollback-check does not claim an unexecuted helm dry-run', () => {
  const src = read('tools/scripts/deploy-rollback-check.sh');
  assert.doesNotMatch(src, /\[dry-run\] helm rollback/);
  assert.match(src, /check-deploy-workflow-contract\.mjs|NOT executed/);
});

// Prod-readiness c1-c3: release shape (shared script, signing, backup, policy).
const rollback = loadWorkflow(read('.github/workflows/rollback.yml'));
const serviceScript = read('tools/scripts/deploy-service-helm.sh');
test('on-disk deploy.yml, rollback.yml and deploy-service-helm.sh satisfy the release contract', () => {
  assert.deepEqual(deployReleaseViolations(base), []);
  assert.deepEqual(rollbackReleaseViolations(rollback), []);
  assert.deepEqual(serviceScriptViolations(serviceScript), []);
});
test('dropping the externalSecret flags from the shared script fails the check', () => {
  const mutated = serviceScript.replace('--set externalSecret.enabled=true', '');
  assert.match(serviceScriptViolations(mutated).join('\n'), /externalSecret\.enabled=true/);
});
test('deploy.yml mutations are detected', () => {
  const mutations = [
    (wf) => {
      wf.jobs['migrate-database'].needs = ['ci-gate', 'prepare', 'build-images'];
    },
    (wf) => {
      delete wf.jobs['predeploy-backup'];
    },
    (wf) => {
      delete wf.jobs['build-images'].permissions;
    },
    (wf) => {
      for (const st of wf.jobs['build-images'].steps) if (st.with) delete st.with.provenance;
    },
    (wf) => {
      wf.jobs.deploy.steps = wf.jobs.deploy.steps.map((st) => ({
        ...st,
        run: st.run?.replace(/cosign verify/g, 'true'),
      }));
    },
    (wf) => {
      wf.jobs['ci-gate'].steps = wf.jobs['ci-gate'].steps.filter(
        (st) => !String(st.run ?? '').includes('--scope staging'),
      );
    },
    (wf) => {
      wf.jobs['ci-gate'].steps = wf.jobs['ci-gate'].steps.filter(
        (st) => !String(st.run ?? '').includes('supply-chain.yml'),
      );
    },
    (wf) => {
      wf.jobs.deploy.steps.push({ run: 'helm upgrade --install x ./chart' });
    },
  ];
  mutations.forEach((mutate, i) => {
    const wf = clone(base);
    mutate(wf);
    assert.ok(deployReleaseViolations(wf).length > 0, `deploy mutation #${i} was not detected`);
  });
});
test('rollback.yml mutations are detected', () => {
  const job = (wf) => Object.values(wf.jobs)[0];
  const mutations = [
    (wf) => {
      const co = job(wf).steps.find((st) => String(st.uses ?? '').startsWith('actions/checkout@'));
      delete co.with;
    },
    (wf) => {
      job(wf).steps = job(wf).steps.filter((st) => !String(st.run ?? '').includes('DISPATCH_REF'));
    },
    (wf) => {
      job(wf).steps.push({ run: 'helm upgrade --install proctira-web ./chart --atomic' });
    },
    (wf) => {
      delete wf.on.workflow_dispatch.inputs.platform;
    },
  ];
  mutations.forEach((mutate, i) => {
    const wf = clone(rollback);
    mutate(wf);
    assert.ok(rollbackReleaseViolations(wf).length > 0, `rollback mutation #${i} was not detected`);
  });
});

// PRC-M255: the platform release (workers + DR CronJobs) is verified and
// deployed by digest, like the thin-chart services.
const platformScript = read('tools/scripts/deploy-platform-helm.sh');
test('on-disk deploy-platform-helm.sh renders digests and refuses an upgrade without them', () => {
  assert.deepEqual(platformScriptViolations(platformScript), []);
});
test('platform digest mutations are detected (PRC-M255)', () => {
  const deployMutations = [
    (wf) => {
      wf.jobs['deploy-platform'].steps = wf.jobs['deploy-platform'].steps.map((st) => ({
        ...st,
        run: st.run?.replace(/cosign verify/g, 'true'),
      }));
    },
    (wf) => {
      wf.jobs['deploy-platform'].steps = wf.jobs['deploy-platform'].steps.map((st) => ({
        ...st,
        run: st.run?.replace(/ETL_WORKER_DIGEST=/g, 'ETL_WORKER_TAG='),
      }));
    },
  ];
  deployMutations.forEach((mutate, i) => {
    const wf = clone(base);
    mutate(wf);
    assert.ok(
      deployReleaseViolations(wf).length > 0,
      `deploy-platform mutation #${i} not detected`,
    );
  });
  const rb = clone(rollback);
  const job = Object.values(rb.jobs)[0];
  job.steps = job.steps.map((st) => ({
    ...st,
    run: st.run?.replace(/DR_TOOLS_DIGEST=/g, 'DR_TOOLS_TAG='),
  }));
  assert.match(rollbackReleaseViolations(rb).join('\n'), /DR_TOOLS_DIGEST/);
  assert.match(
    platformScriptViolations(
      platformScript.replace(/must be set for upgrade \(PRC-M255/g, 'x'),
    ).join('\n'),
    /refuse to run without the verified digests/,
  );
});

// PRC-M513: staging before production on every path, and post-deploy
// auto-rollback of the releases this run upgraded.
function runStep(job, name, env, { upgraded } = {}) {
  const step = base.jobs[job].steps.find((st) => st.name === name || st.id === name);
  assert.ok(step?.run, `${job}: step ${name}`);
  const dir = mkdtempSync(join(tmpdir(), 'deploy-step-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(join(bin, 'helm'), `#!/usr/bin/env bash\necho "helm $*" >> '${log}'\n`);
  chmodSync(join(bin, 'helm'), 0o755);
  const out = join(dir, 'output');
  const summary = join(dir, 'summary');
  writeFileSync(out, '');
  writeFileSync(summary, '');
  if (upgraded !== undefined) writeFileSync(join(dir, 'upgraded-services.txt'), upgraded);
  const script = join(dir, 'step.sh');
  writeFileSync(script, step.run);
  const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
      RUNNER_TEMP: dir,
      ...env,
    },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const output = readFileSync(out, 'utf8');
  rmSync(dir, { recursive: true, force: true });
  return { ...res, calls, output };
}
test('the automatic workflow_run deploy from main goes to staging, not production', () => {
  for (const branch of ['main', 'develop']) {
    const r = runStep('prepare', 'env', {
      EVENT_NAME: 'workflow_run',
      RUN_EVENT: 'push',
      HEAD_BRANCH: branch,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.output.trim(), 'environment=staging', branch);
  }
  const manual = runStep('prepare', 'env', {
    EVENT_NAME: 'workflow_dispatch',
    INPUT_ENVIRONMENT: 'production',
  });
  assert.equal(manual.output.trim(), 'environment=production');
});
const ROLLBACK_STEP = "Roll back this run's upgrades after a failure (PRC-M513)";
test('a failure after upgrades rolls back exactly the releases this run upgraded', () => {
  const r = runStep(
    'deploy',
    ROLLBACK_STEP,
    { ENVIRONMENT: 'production' },
    { upgraded: 'api-gateway\nweb\n' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.calls.map((c) => c.split(' ').slice(0, 3).join(' ')),
    ['helm rollback proctira-api-gateway', 'helm rollback proctira-web'],
  );
  const none = runStep('deploy', ROLLBACK_STEP, { ENVIRONMENT: 'production' });
  assert.equal(none.status, 0, none.stderr);
  assert.deepEqual(none.calls, [], 'nothing upgraded, nothing rolled back');
});
test('staging-first and auto-rollback mutations are detected (PRC-M513)', () => {
  const mutations = [
    (wf) => {
      const st = wf.jobs.prepare.steps.find((x) => x.id === 'env');
      st.run = st.run.replace('echo "environment=staging"', 'echo "environment=production"');
    },
    (wf) => {
      wf.jobs.deploy.steps = wf.jobs.deploy.steps.filter((st) => st.name !== ROLLBACK_STEP);
    },
    (wf) => {
      const st = wf.jobs.deploy.steps.find((x) => x.name === ROLLBACK_STEP);
      st.if = 'always()';
    },
    (wf) => {
      wf.jobs.deploy.steps = wf.jobs.deploy.steps.map((st) => ({
        ...st,
        run: st.run?.replace(/>> "\$\{UPGRADED_LIST\}"/g, '> /dev/null'),
      }));
    },
  ];
  mutations.forEach((mutate, i) => {
    const wf = clone(base);
    mutate(wf);
    assert.ok(deployReleaseViolations(wf).length > 0, `M513 mutation #${i} was not detected`);
  });
});
