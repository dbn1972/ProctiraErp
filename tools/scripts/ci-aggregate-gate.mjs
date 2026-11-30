#!/usr/bin/env node
/**
 * CI aggregate gate (W1-OPS-05 B2).
 *
 * Validates upstream CI job results against detect-changes outputs. Fails closed
 * when any required job failed/cancelled, or when a job was skipped without a
 * proven path-filter justification (skip cascade).
 *
 * Usage: node tools/scripts/ci-aggregate-gate.mjs
 * Env: see evaluate() inputs — wired from ci.yml needs.*.result outputs.
 */
import { appendFileSync } from 'node:fs';

const TRUTHY = new Set(['true', '1', 'yes']);

function truthy(value) {
  return TRUTHY.has(String(value ?? '').toLowerCase());
}

function codeChanged(changes) {
  return (
    truthy(changes.packagesChanged) ||
    truthy(changes.appsChanged) ||
    truthy(changes.sharedChanged) ||
    // Infra-only PRs still need the lint→unit→tenant-isolation chain
    // (W1-OPS-05 — infra filtered + gated).
    truthy(changes.infraChanged)
  );
}

function frontendGate(changes) {
  return truthy(changes.frontendChanged) || truthy(changes.sharedChanged);
}

function backendGate(changes) {
  return (
    truthy(changes.backendChanged) ||
    truthy(changes.sharedChanged) ||
    // Helm/compose/Dockerfile changes must not proven-skip integration.
    truthy(changes.infraChanged)
  );
}

/** Ungated Playwright lives in Integration Tests, including web-only diffs. */
function integrationGate(changes) {
  return backendGate(changes) || truthy(changes.frontendChanged);
}

function secondaryAppsGate(changes) {
  // W1-OPS-12: only when secondary Next apps (or the e2e harness) change.
  // Do not key on broad shared/docs — keeps CI cost bounded.
  return truthy(changes.secondaryAppsChanged);
}

function mobileFlutterGate(changes) {
  // W1-OPS-07: Flutter analyze+test when apps/mobile (or flutter-core / harness) change.
  return truthy(changes.mobileFlutterChanged);
}

/**
 * @param {{
 *   changes: Record<string, string | undefined>,
 *   results: Record<string, string | undefined>,
 * }} input
 */
export function evaluate({ changes, results }) {
  const report = {
    ok: true,
    failures: [],
    unprovenSkips: [],
    provenSkips: [],
    successes: [],
  };

  // PRC-M427: every change flag MUST be present and bound to exactly 'true' or
  // 'false'. A missing (renamed/unset) flag or a non-boolean value would make
  // `truthy()` read false and silently convert required jobs into "proven
  // skips". Fail closed instead.
  const REQUIRED_CHANGE_FLAGS = [
    'packagesChanged',
    'appsChanged',
    'sharedChanged',
    'frontendChanged',
    'backendChanged',
    'infraChanged',
    'secondaryAppsChanged',
    'mobileFlutterChanged',
  ];
  const invalidFlags = [];
  for (const name of REQUIRED_CHANGE_FLAGS) {
    const value = changes[name];
    if (value !== 'true' && value !== 'false') {
      invalidFlags.push({ name, value: value ?? '<unset>' });
    }
  }
  if (invalidFlags.length > 0) {
    report.ok = false;
    for (const f of invalidFlags) {
      report.failures.push({
        job: `change-flag:${f.name}`,
        result: f.value,
        reason:
          "change flag must be exactly 'true' or 'false' (unset/renamed detect-changes output)",
      });
    }
    return report;
  }

  const detectResult = results.detectChanges ?? 'unknown';
  if (detectResult !== 'success') {
    report.ok = false;
    report.failures.push({
      job: 'detect-changes',
      result: detectResult,
      reason: 'change detection must succeed before CI can be certified',
    });
    return report;
  }

  const gates = [
    { job: 'lint', result: results.lint, requiredWhen: () => codeChanged(changes) },
    { job: 'typecheck', result: results.typecheck, requiredWhen: () => codeChanged(changes) },
    { job: 'unit-test', result: results.unitTest, requiredWhen: () => codeChanged(changes) },
    { job: 'build', result: results.build, requiredWhen: () => codeChanged(changes) },
    {
      job: 'bundle-budget',
      result: results.bundleBudget,
      requiredWhen: () => frontendGate(changes),
    },
    { job: 'lighthouse', result: results.lighthouse, requiredWhen: () => frontendGate(changes) },
    {
      job: 'integration-test',
      result: results.integrationTest,
      requiredWhen: () => integrationGate(changes),
    },
    { job: 'dod-checks', result: results.dodChecks, requiredWhen: () => codeChanged(changes) },
    {
      job: 'tenant-isolation',
      result: results.tenantIsolation,
      requiredWhen: () => codeChanged(changes),
    },
    {
      job: 'restore-drill-evidence',
      result: results.restoreDrillEvidence,
      requiredWhen: () => true,
    },
    {
      job: 'prisma-sql-drift',
      result: results.prismaSqlDrift,
      requiredWhen: () => true,
    },
    {
      job: 'strict-tenant-fks',
      result: results.strictTenantFks,
      requiredWhen: () => true,
    },
    {
      job: 'tenant-id-indexes',
      result: results.tenantIdIndexes,
      requiredWhen: () => true,
    },
    {
      job: 'migration-timeouts',
      result: results.migrationTimeouts,
      requiredWhen: () => true,
    },
    // PRC-M425: @proctira/migrations (legacy import tooling) tests + typecheck.
    {
      job: 'migrations-tools',
      result: results.migrationsTools,
      requiredWhen: () => true,
    },
    {
      job: 'codeowners-gate',
      result: results.codeownersGate,
      requiredWhen: () => true,
    },
    {
      job: 'reusable-ci-assets',
      result: results.reusableCiAssets,
      requiredWhen: () => true,
    },
    {
      job: 'runtime-table-privileges',
      result: results.runtimeTablePrivileges,
      requiredWhen: () => true,
    },
    {
      job: 'runtime-role-gate',
      result: results.runtimeRoleGate,
      requiredWhen: () => true,
    },
    // PRC-M428 / PRC-L307: static ops gates (helm-template.yml) and workflow
    // lint (actionlint.yml) are always required, independent of path filters.
    {
      job: 'helm-template',
      result: results.helmTemplate,
      requiredWhen: () => true,
    },
    {
      job: 'workflow-lint',
      result: results.workflowLint,
      requiredWhen: () => true,
    },
    {
      job: 'security-scans',
      result: results.securityScans,
      requiredWhen: () => true,
    },
    {
      job: 'secondary-apps-e2e',
      result: results.secondaryAppsE2e,
      requiredWhen: () => secondaryAppsGate(changes),
    },
    {
      job: 'mobile-flutter',
      result: results.mobileFlutter,
      requiredWhen: () => mobileFlutterGate(changes),
    },
  ];

  for (const gate of gates) {
    const result = gate.result ?? 'unknown';
    const required = gate.requiredWhen();

    if (result === 'failure' || result === 'cancelled') {
      report.ok = false;
      report.failures.push({
        job: gate.job,
        result,
        reason: 'job did not succeed',
      });
      continue;
    }

    if (result === 'success') {
      report.successes.push({ job: gate.job, required });
      continue;
    }

    if (result === 'skipped') {
      if (required) {
        report.ok = false;
        report.unprovenSkips.push({
          job: gate.job,
          reason: 'skipped while path filters require this job (possible skip cascade)',
        });
      } else {
        report.provenSkips.push({ job: gate.job, reason: 'path filters did not require this job' });
      }
      continue;
    }

    report.ok = false;
    report.failures.push({
      job: gate.job,
      result,
      reason: 'unexpected job result',
    });
  }

  return report;
}

function formatSummary(report) {
  const lines = ['## CI Aggregate Gate (W1-OPS-05 B2)', ''];
  if (report.ok) {
    lines.push('**Status:** pass — all required jobs succeeded or skips are proven.');
  } else {
    lines.push('**Status:** fail — closed gate blocked merge certification.');
  }
  lines.push('');

  if (report.failures.length) {
    lines.push('### Failures');
    for (const item of report.failures) {
      lines.push(`- \`${item.job}\`: ${item.result} — ${item.reason}`);
    }
    lines.push('');
  }

  if (report.unprovenSkips.length) {
    lines.push('### Unproven skips (fail closed)');
    for (const item of report.unprovenSkips) {
      lines.push(`- \`${item.job}\`: ${item.reason}`);
    }
    lines.push('');
  }

  if (report.provenSkips.length) {
    lines.push('### Proven skips');
    for (const item of report.provenSkips) {
      lines.push(`- \`${item.job}\`: ${item.reason}`);
    }
    lines.push('');
  }

  if (report.successes.length) {
    lines.push('### Successful jobs');
    for (const item of report.successes) {
      lines.push(`- \`${item.job}\`${item.required ? ' (required)' : ' (optional run)'}`);
    }
  }

  return lines.join('\n');
}

function readEnv() {
  return {
    changes: {
      packagesChanged: process.env.PACKAGES_CHANGED,
      appsChanged: process.env.APPS_CHANGED,
      sharedChanged: process.env.SHARED_CHANGED,
      frontendChanged: process.env.FRONTEND_CHANGED,
      backendChanged: process.env.BACKEND_CHANGED,
      infraChanged: process.env.INFRA_CHANGED,
      secondaryAppsChanged: process.env.SECONDARY_APPS_CHANGED,
      mobileFlutterChanged: process.env.MOBILE_FLUTTER_CHANGED,
    },
    results: {
      detectChanges: process.env.DETECT_CHANGES_RESULT,
      lint: process.env.LINT_RESULT,
      typecheck: process.env.TYPECHECK_RESULT,
      unitTest: process.env.UNIT_TEST_RESULT,
      build: process.env.BUILD_RESULT,
      bundleBudget: process.env.BUNDLE_BUDGET_RESULT,
      lighthouse: process.env.LIGHTHOUSE_RESULT,
      integrationTest: process.env.INTEGRATION_TEST_RESULT,
      dodChecks: process.env.DOD_CHECKS_RESULT,
      tenantIsolation: process.env.TENANT_ISOLATION_RESULT,
      restoreDrillEvidence: process.env.RESTORE_DRILL_EVIDENCE_RESULT,
      prismaSqlDrift: process.env.PRISMA_SQL_DRIFT_RESULT,
      strictTenantFks: process.env.STRICT_TENANT_FKS_RESULT,
      tenantIdIndexes: process.env.TENANT_ID_INDEXES_RESULT,
      migrationTimeouts: process.env.MIGRATION_TIMEOUTS_RESULT,
      migrationsTools: process.env.MIGRATIONS_TOOLS_RESULT,
      codeownersGate: process.env.CODEOWNERS_GATE_RESULT,
      reusableCiAssets: process.env.REUSABLE_CI_ASSETS_RESULT,
      runtimeTablePrivileges: process.env.RUNTIME_TABLE_PRIVILEGES_RESULT,
      runtimeRoleGate: process.env.RUNTIME_ROLE_GATE_RESULT,
      securityScans: process.env.SECURITY_SCANS_RESULT,
      helmTemplate: process.env.HELM_TEMPLATE_RESULT,
      workflowLint: process.env.WORKFLOW_LINT_RESULT,
      secondaryAppsE2e: process.env.SECONDARY_APPS_E2E_RESULT,
      mobileFlutter: process.env.MOBILE_FLUTTER_RESULT,
    },
  };
}

function main() {
  const report = evaluate(readEnv());
  const summary = formatSummary(report);
  console.log(summary);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${summary}\n`);
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  main();
}
