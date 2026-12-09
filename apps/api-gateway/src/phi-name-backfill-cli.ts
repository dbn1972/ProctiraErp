/**
 * AIT-T10-002: operator-run backfill of legacy plaintext condition names and diagnosis
 * conditions into the PHI envelope (docs/runbooks/secret-rotation.md, data encryption keys).
 * Never runs on its own; new writes are already encrypted and reads accept both forms.
 *
 *   DATABASE_URL=<runtime proctira_app URL> [PHI envelope env as for the gateway] \
 *     pnpm --filter @proctira/api-gateway exec tsx src/phi-name-backfill-cli.ts      # dry run
 *   PHI_BACKFILL_APPLY=1 ... same command                                             # encrypt
 *
 * Prints counts per column only (no values). Exit 0 on success, 1 on error, 2 when
 * DATABASE_URL is missing.
 */
import {
  assertPhiEnvelopeConfigured,
  backfillPhiNameColumns,
  createPhiKmsClientFromEnv,
  ensurePhiEnvelopeProvider,
} from '@proctira/backend-health';
import { getSharedPgPool } from '@proctira/database';

async function main(): Promise<number> {
  const pool = getSharedPgPool();
  if (!pool) {
    process.stderr.write('phi-name-backfill: DATABASE_URL is required\n');
    return 2;
  }
  const apply = process.env['PHI_BACKFILL_APPLY'] === '1';
  // Same envelope boot as the gateway's health plugin (domain-plugins.ts).
  assertPhiEnvelopeConfigured();
  await ensurePhiEnvelopeProvider(process.env, { kmsClient: await createPhiKmsClientFromEnv() });
  const counts = await backfillPhiNameColumns(pool, { apply });
  for (const c of counts) {
    process.stdout.write(
      `${c.table}.${c.column}: plaintext ${c.plaintext}, encrypted ${c.encrypted}, skipped ${c.skipped}${apply ? '' : ' (dry run)'}\n`,
    );
  }
  await pool.end();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(
      `phi-name-backfill: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  },
);
