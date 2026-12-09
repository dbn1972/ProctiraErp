#!/usr/bin/env node
/**
 * AIT-T10-003 — re-apply completed erasures to a restored database (DPDP s.12(3)).
 *
 * A dump taken before an erasure brings the erased subject back. This reads every completed
 * `privacy_erasure_requests` row of ERASURE_SOURCE_DATABASE_URL and re-runs the ones the
 * restored database (DATABASE_URL, runtime role) does not show as completed, through the
 * gateway's privacy worker code (apps/api-gateway/src/reapply-erasures-cli.ts). Run it from
 * a repository checkout at the deployed commit with dependencies installed
 * (`pnpm install --frozen-lockfile`), before traffic is switched to the restored database.
 *
 * Env: DATABASE_URL, ERASURE_SOURCE_DATABASE_URL, optional ERASURE_FINANCE_HEALTH_MODE,
 * ARTIFACT_DIR. Exit code of the CLI: 0 all completed, 1 a re-apply failed, 2 configuration.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function reapplyCommand() {
  return {
    cmd: 'pnpm',
    args: ['--filter', '@proctira/api-gateway', 'exec', 'tsx', 'src/reapply-erasures-cli.ts'],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const name of ['DATABASE_URL', 'ERASURE_SOURCE_DATABASE_URL']) {
    if (!process.env[name]?.trim()) {
      process.stderr.write(`reapply-erasures: ${name} is required\n`);
      process.exit(2);
    }
  }
  const { cmd, args } = reapplyCommand();
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env: process.env });
  process.exit(r.status ?? 1);
}
