#!/usr/bin/env node
/**
 * PRC-L182 — YAML-backed W1-OPS-15 contract for .github/workflows/deploy.yml
 * (replaces `grep -A40 … | grep -q 'exit 1'` windows).
 *
 * Asserts the job graph and step bodies:
 *   - prepare job: the step printing the production W1-OPS-15 error exits 1
 *     on the very next executable line
 *   - deploy-secrets-gate job: needs prepare, `if:` uses always(), and a
 *     non-conditional step reads can-deploy and ends in an executable `exit 1`
 *
 * Prod-readiness c1-c3 (release shape, PRC-H062 / PRC-M255 / PRC-M258 / PRC-M513 /
 * PRC-L307), asserted on deploy.yml, rollback.yml and the shared script:
 *   - tools/scripts/deploy-service-helm.sh passes --atomic, --wait and the
 *     externalSecret flags (enabled, store, shared remote key)
 *   - deploy.yml `deploy` and rollback.yml both call that script; neither runs
 *     an inline `helm upgrade` / `helm rollback` for thin-chart services
 *   - rollback.yml has the platform mode (deploy-platform-helm.sh rollback),
 *     checks out main and refuses production dispatches from other refs, and
 *     runs cosign verify before an image-tag rollback
 *   - deploy.yml: production dispatch only from main + staging first, Supply
 *     Chain gate, provenance/SBOM/cosign sign in build-images, cosign verify +
 *     digest in deploy, and predeploy-backup before migrate-database
 *   - PRC-M255: deploy-platform and the rollback.yml platform path cosign
 *     verify the worker / DR images and pass their digests to
 *     deploy-platform-helm.sh, which renders image.digest and refuses an
 *     upgrade without them
 *
 * Usage: node tools/scripts/check-deploy-workflow-contract.mjs [deploy.yml] [rollback.yml]
 * Exits 1 on any violation, invalid YAML, or missing file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSoftContinue, loadWorkflow } from './check-workflow-step-contracts.mjs';

export const PROD_MARKER =
  'W1-OPS-15: Production deploy requires REGISTRY_USERNAME and REGISTRY_PASSWORD';

/** Executable (non-blank, non-comment) shell lines of a step. */
export function execLines(run) {
  return String(run ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/**
 * @param {Record<string, any>} wf parsed deploy workflow
 * @returns {string[]}
 */
export function deployContractViolations(wf) {
  const out = [];
  const prepare = wf.jobs.prepare;
  if (!prepare) {
    out.push('missing prepare job');
  } else {
    const steps = (prepare.steps ?? []).filter(
      (s) => s && String(s.run ?? '').includes(PROD_MARKER),
    );
    if (steps.length === 0) out.push('prepare: no step emits the production W1-OPS-15 error');
    for (const step of steps) {
      if (isSoftContinue(step['continue-on-error'])) {
        out.push(`prepare step "${step.name}": continue-on-error must be false/absent`);
      }
      const lines = execLines(step.run);
      const at = lines.findIndex((l) => l.includes(PROD_MARKER));
      if (lines[at + 1] !== 'exit 1') {
        out.push(
          `prepare step "${step.name}": production secrets error must be followed by exit 1`,
        );
      }
      if (
        String(step.env?.ENVIRONMENT ?? '').replace(/\s/g, '') !==
        '${{steps.env.outputs.environment}}'
      ) {
        out.push(`prepare step "${step.name}": must bind ENVIRONMENT from steps.env`);
      }
    }
  }

  const gate = wf.jobs['deploy-secrets-gate'];
  if (!gate) {
    out.push('missing deploy-secrets-gate job');
    return out;
  }
  if (!asArray(gate.needs).includes('prepare')) out.push('deploy-secrets-gate must need prepare');
  if (!/\balways\(\)/.test(String(gate.if ?? ''))) {
    out.push('deploy-secrets-gate if: must use always() so a skipped deploy still evaluates');
  }
  if (isSoftContinue(gate['continue-on-error'])) {
    out.push('deploy-secrets-gate: continue-on-error must be false/absent');
  }
  const failing = (gate.steps ?? []).filter(
    (s) =>
      s &&
      s.if === undefined &&
      !isSoftContinue(s['continue-on-error']) &&
      JSON.stringify(s.env ?? {}).includes('needs.prepare.outputs.can-deploy') &&
      execLines(s.run).at(-1) === 'exit 1',
  );
  if (failing.length === 0) {
    out.push('deploy-secrets-gate: needs a blocking step that reads can-deploy and ends in exit 1');
  }
  return out;
}

export const SERVICE_SCRIPT = 'tools/scripts/deploy-service-helm.sh';
const SERVICE_UPGRADE = 'bash tools/scripts/deploy-service-helm.sh upgrade';
const SERVICE_ROLLBACK = 'bash tools/scripts/deploy-service-helm.sh rollback';
const PLATFORM_ROLLBACK = 'bash tools/scripts/deploy-platform-helm.sh rollback';
const PLATFORM_UPGRADE = 'bash tools/scripts/deploy-platform-helm.sh upgrade';
const INLINE_HELM = /(^|[\s;&|(])helm\s+(upgrade|rollback|install)\b/;
const runOf = (job) => (job?.steps ?? []).map((s) => String(s?.run ?? '')).join('\n');
const execOf = (job) => execLines(runOf(job)).join('\n');
/** Executable lines that are not `echo` (plan/summary text may name helm). */
const commandsOf = (job) =>
  execLines(runOf(job))
    .filter((l) => !/^echo\b/.test(l))
    .join('\n');
/** Flags the shared thin-chart script must always pass (c1). */
export function serviceScriptViolations(text) {
  const out = [];
  const lines = execLines(text).join('\n');
  for (const [re, what] of [
    [/--atomic/, '--atomic'],
    [/--wait/, '--wait'],
    [/--set externalSecret\.enabled=true/, 'externalSecret.enabled=true'],
    [/externalSecret\.secretStoreRef\.name=\$\{EXTERNAL_SECRET_STORE\}/, 'the secret store'],
    [/externalSecret\.sharedRemoteKey=\$\{SHARED_REMOTE_KEY\}/, 'the shared remote key'],
    [/image\.digest=\$\{IMAGE_DIGEST\}/, 'image.digest when IMAGE_DIGEST is set'],
    [/etl-worker \| exam-document-worker \| dr-tools\)/, 'the platform-image refusal'],
  ]) {
    if (!re.test(lines)) out.push(`${SERVICE_SCRIPT}: must pass ${what}`);
  }
  return out;
}
/** Release-shape contract for deploy.yml (c1-c3). */
export function deployReleaseViolations(wf) {
  const out = [];
  const jobs = wf.jobs ?? {};
  const deploy = jobs.deploy;
  const deployExec = execOf(deploy);
  if (!deployExec.includes(SERVICE_UPGRADE)) {
    out.push(`deploy: must run "${SERVICE_UPGRADE}" (c1 shared script)`);
  }
  if (INLINE_HELM.test(commandsOf(deploy)))
    out.push('deploy: no inline helm upgrade/rollback (use the script)');
  const verifyAt = deployExec.indexOf('cosign verify');
  if (verifyAt < 0 || verifyAt > deployExec.indexOf(SERVICE_UPGRADE)) {
    out.push('deploy: cosign verify must run before deploy-service-helm.sh (PRC-M255)');
  }
  if (!/IMAGE_DIGEST=/.test(deployExec) || !/imagetools inspect/.test(deployExec)) {
    out.push('deploy: must resolve the image digest and pass IMAGE_DIGEST (PRC-M255)');
  }
  const build = jobs['build-images'];
  const buildWith = JSON.stringify((build?.steps ?? []).map((s) => s?.with ?? {}));
  if (build?.permissions?.['id-token'] !== 'write') {
    out.push('build-images: needs id-token: write for keyless cosign (PRC-M255)');
  }
  if (!buildWith.includes('"provenance":"mode=max"') || !/"sbom":(true|"true")/.test(buildWith)) {
    out.push('build-images: provenance mode=max and sbom must be on (PRC-M255)');
  }
  if (!/cosign sign /.test(execOf(build))) out.push('build-images: must cosign sign the digest');
  const backup = jobs['predeploy-backup'];
  if (!backup) {
    out.push('missing predeploy-backup job (PRC-M258)');
  } else {
    if (!execOf(backup).includes('bash tools/scripts/predeploy-backup.sh')) {
      out.push('predeploy-backup: must run tools/scripts/predeploy-backup.sh');
    }
    // PRC-M258 (DR4-5): the first-install branch is proven by the migrator
    // (fresh database), never by a workflow input or variable bypass.
    const backupJson = JSON.stringify(backup);
    if (/ALLOW_FIRST_DEPLOY_WITHOUT_BACKUP|vars\.ALLOW_|inputs\./.test(backupJson)) {
      out.push('predeploy-backup: no input/variable may skip the pre-deploy backup (PRC-M258)');
    }
    const backupStep = (backup.steps ?? []).find((s) =>
      String(s?.run ?? '').includes('predeploy-backup.sh'),
    );
    if (
      String(backupStep?.env?.MIGRATOR_DATABASE_URL ?? '').replace(/\s/g, '') !==
      '${{secrets.MIGRATOR_DATABASE_URL}}'
    ) {
      out.push('predeploy-backup: must pass MIGRATOR_DATABASE_URL for the fresh-database check');
    }
  }
  if (!asArray(jobs['migrate-database']?.needs).includes('predeploy-backup')) {
    out.push('migrate-database must need predeploy-backup (PRC-M258)');
  }
  const gate = jobs['ci-gate'];
  const gateSteps = gate?.steps ?? [];
  const refStep = gateSteps.find((s) => String(s?.run ?? '').includes('refs/heads/main'));
  if (!refStep || !/inputs\.environment == 'production'/.test(String(refStep.if ?? ''))) {
    out.push('ci-gate: production dispatch must require refs/heads/main (PRC-M513)');
  }
  const staging = gateSteps.find((s) => String(s?.run ?? '').includes('--scope staging'));
  if (!staging || !/identical \| ahead\)/.test(String(staging.run))) {
    out.push('ci-gate: production dispatch must require the SHA on staging first (PRC-M513)');
  }
  if (!gateSteps.some((s) => /--workflow-file supply-chain\.yml/.test(String(s?.run ?? '')))) {
    out.push('ci-gate: must require a successful Supply Chain run (PRC-L307)');
  }
  // PRC-M513: staging before production on every path. The automatic
  // workflow_run deploy goes to staging; production comes only from a manual
  // dispatch, which the ci-gate steps above restrict to main + staging first.
  const envStep = (jobs.prepare?.steps ?? []).find((s) => s?.id === 'env');
  const envRun = execLines(envStep?.run).join('\n');
  if (!envStep || /environment=production/.test(envRun)) {
    out.push('prepare: only a manual dispatch may select production (PRC-M513 staging first)');
  }
  if (!/environment=\$\{INPUT_ENVIRONMENT\}/.test(envRun)) {
    out.push('prepare: a manual dispatch must use inputs.environment');
  }
  // PRC-M513: post-deploy auto-rollback. Each release this run upgraded is
  // recorded; any later failure in the job rolls those back (--atomic only
  // covers the release that failed).
  if (!/>> "\$\{UPGRADED_LIST\}"/.test(deployExec)) {
    out.push('deploy: must record each upgraded service for the auto-rollback (PRC-M513)');
  }
  const autoRollback = (deploy?.steps ?? []).find(
    (s) =>
      /\bfailure\(\)/.test(String(s?.if ?? '')) &&
      execLines(s?.run).join('\n').includes(SERVICE_ROLLBACK),
  );
  if (!autoRollback || !String(autoRollback.run).includes('UPGRADED_LIST')) {
    out.push(
      'deploy: needs an if: failure() step that rolls back the recorded upgrades (PRC-M513)',
    );
  }
  // PRC-M255: the platform release (workers + DR CronJobs) deploys the same
  // signed digests as the thin chart: cosign verify, then upgrade by digest.
  const platformExec = execOf(jobs['deploy-platform']);
  const platformUpgradeAt = platformExec.indexOf(PLATFORM_UPGRADE);
  const platformVerifyAt = platformExec.indexOf('cosign verify');
  if (platformUpgradeAt < 0) {
    out.push(`deploy-platform: must run "${PLATFORM_UPGRADE}"`);
  } else if (platformVerifyAt < 0 || platformVerifyAt > platformUpgradeAt) {
    out.push('deploy-platform: cosign verify must run before deploy-platform-helm.sh (PRC-M255)');
  }
  for (const v of PLATFORM_DIGEST_VARS) {
    if (!new RegExp(`\\b${v}=`).test(platformExec)) {
      out.push(`deploy-platform: must pass the verified ${v} (PRC-M255)`);
    }
  }
  return out;
}

/** Per-image digest variables deploy-platform-helm.sh renders as image.digest. */
export const PLATFORM_DIGEST_VARS = ['ETL_WORKER_DIGEST', 'EXAM_WORKER_DIGEST', 'DR_TOOLS_DIGEST'];
export const PLATFORM_SCRIPT = 'tools/scripts/deploy-platform-helm.sh';
/** PRC-M255: the platform script renders digests and refuses an upgrade without them. */
export function platformScriptViolations(text) {
  const out = [];
  const lines = execLines(text).join('\n');
  for (const [key, v] of [
    ['etlWorker', 'ETL_WORKER_DIGEST'],
    ['examDocumentWorker', 'EXAM_WORKER_DIGEST'],
    ['dr', 'DR_TOOLS_DIGEST'],
  ]) {
    if (!lines.includes(`${key}:${v}`)) {
      out.push(`${PLATFORM_SCRIPT}: must map ${v} to ${key}.image.digest`);
    }
  }
  if (!/--set-string "\$\{key\}\.image\.digest=\$\{val\}"/.test(lines)) {
    out.push(`${PLATFORM_SCRIPT}: must pass --set-string <key>.image.digest`);
  }
  if (!/must be set for upgrade \(PRC-M255/.test(lines)) {
    out.push(`${PLATFORM_SCRIPT}: upgrade must refuse to run without the verified digests`);
  }
  return out;
}
/** Release-shape contract for rollback.yml (c1-c2). */
export function rollbackReleaseViolations(wf) {
  const out = [];
  const job = Object.values(wf.jobs ?? {})[0];
  const exec = execOf(job);
  for (const cmd of [SERVICE_UPGRADE, SERVICE_ROLLBACK, PLATFORM_ROLLBACK]) {
    if (!exec.includes(cmd)) out.push(`rollback.yml: must run "${cmd}"`);
  }
  if (INLINE_HELM.test(commandsOf(job))) {
    out.push('rollback.yml: no inline helm upgrade/rollback (it dropped the ExternalSecret)');
  }
  const verifyAt = exec.indexOf('cosign verify');
  if (verifyAt < 0 || verifyAt > exec.indexOf(SERVICE_UPGRADE)) {
    out.push('rollback.yml: cosign verify must precede an image-tag rollback (PRC-M513)');
  }
  const checkout = (job?.steps ?? []).find((s) =>
    String(s?.uses ?? '').startsWith('actions/checkout@'),
  );
  if (checkout?.with?.ref !== 'refs/heads/main') {
    out.push('rollback.yml: must check out refs/heads/main (PRC-M513)');
  }
  const refusal = (job?.steps ?? []).find((s) => String(s?.run ?? '').includes('refs/heads/main'));
  if (!refusal || !/inputs\.environment == 'production'/.test(String(refusal.if ?? ''))) {
    out.push('rollback.yml: must refuse production dispatches from other refs (PRC-M513)');
  }
  // PRC-M255: a platform image-tag rollback deploys the digests it verified.
  for (const v of PLATFORM_DIGEST_VARS) {
    if (!new RegExp(`\\b${v}=`).test(exec)) {
      out.push(`rollback.yml: platform upgrade must pass the verified ${v} (PRC-M255)`);
    }
  }
  const inputs = (wf.on ?? wf[true])?.workflow_dispatch?.inputs ?? {};
  if (inputs.platform?.type !== 'boolean') out.push('rollback.yml: missing boolean platform input');
  return out;
}
const isDirect =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const file = process.argv[2] ?? '.github/workflows/deploy.yml';
  const rollbackFile = process.argv[3] ?? '.github/workflows/rollback.yml';
  let failures;
  try {
    for (const f of [file, rollbackFile, SERVICE_SCRIPT, PLATFORM_SCRIPT]) {
      if (!existsSync(resolve(f))) throw new Error(`${f}: missing`);
    }
    const wf = loadWorkflow(readFileSync(resolve(file), 'utf8'), file);
    failures = [
      ...deployContractViolations(wf),
      ...deployReleaseViolations(wf),
      ...rollbackReleaseViolations(
        loadWorkflow(readFileSync(resolve(rollbackFile), 'utf8'), rollbackFile),
      ),
      ...serviceScriptViolations(readFileSync(resolve(SERVICE_SCRIPT), 'utf8')),
      ...platformScriptViolations(readFileSync(resolve(PLATFORM_SCRIPT), 'utf8')),
    ];
  } catch (err) {
    console.error(
      `check-deploy-workflow-contract: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  if (failures.length > 0) {
    console.error('check-deploy-workflow-contract: FAIL');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('check-deploy-workflow-contract: PASS');
}
