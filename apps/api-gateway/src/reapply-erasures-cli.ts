/**
 * AIT-T10-003: re-apply completed erasures to a restored database before traffic is
 * switched to it (docs/runbooks/restore.md §4a, tools/scripts/reapply-erasures.mjs).
 *
 * Env:
 *   DATABASE_URL                  the restored database, runtime role (proctira_app), as the
 *                                 gateway connects; the erasures run through the same
 *                                 PrivacyService / PgDomainSubjectAnonymizer wiring as
 *                                 domain-plugins.ts.
 *   ERASURE_SOURCE_DATABASE_URL   read access to the database holding the newest erasure
 *                                 history (the damaged database kept for forensics, or the
 *                                 one the restore replaces). Required.
 *   ERASURE_FINANCE_HEALTH_MODE   as for the gateway (default retain).
 *   ARTIFACT_DIR                  optional: writes erasure-reapply.json (ids and statuses only).
 *
 * Exit 0 when every completed source erasure is completed in the restored database, 1 when
 * any re-apply failed (do not switch traffic), 2 on a configuration error.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createPrivacyRepository,
  PgDomainSubjectAnonymizer,
  PrivacyService,
  readFinanceHealthErasureMode,
  reapplyCompletedErasures,
} from '@proctira/backend-privacy';
import { getSharedPgPool } from '@proctira/database';

async function main(): Promise<number> {
  const sourceUrl = process.env['ERASURE_SOURCE_DATABASE_URL']?.trim();
  const targetPool = getSharedPgPool();
  if (!targetPool || !sourceUrl) {
    process.stderr.write(
      'reapply-erasures: DATABASE_URL (restored database) and ERASURE_SOURCE_DATABASE_URL are required\n',
    );
    return 2;
  }
  if (sourceUrl === process.env['DATABASE_URL']?.trim()) {
    process.stderr.write(
      'reapply-erasures: ERASURE_SOURCE_DATABASE_URL must name the source database, not the restored one\n',
    );
    return 2;
  }
  const sourcePool = getSharedPgPool(sourceUrl);
  if (!sourcePool) return 2;
  const service = new PrivacyService(createPrivacyRepository(), {
    anonymizer: new PgDomainSubjectAnonymizer(targetPool, {
      financeHealthMode: readFinanceHealthErasureMode(),
    }),
  });
  const outcomes = await reapplyCompletedErasures({
    source: sourcePool,
    target: targetPool,
    runner: service,
  });
  const counts = { 'already-completed': 0, reapplied: 0, failed: 0 };
  for (const o of outcomes) counts[o.action] += 1;
  for (const o of outcomes.filter((x) => x.action !== 'already-completed')) {
    process.stdout.write(
      `${o.action} tenant=${o.tenantId} request=${o.requestId} job=${o.jobId ?? '-'} status=${o.jobStatus ?? '-'}${o.detail ? ` detail=${o.detail}` : ''}\n`,
    );
  }
  process.stdout.write(
    `reapply-erasures: ${outcomes.length} completed erasure(s) in the source; already completed ${counts['already-completed']}, re-applied ${counts.reapplied}, failed ${counts.failed}\n`,
  );
  const dir = process.env['ARTIFACT_DIR']?.trim();
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'erasure-reapply.json'),
      `${JSON.stringify({ generatedAt: new Date().toISOString(), counts, outcomes }, null, 2)}\n`,
    );
  }
  await Promise.all([sourcePool.end(), targetPool.end()]);
  return counts.failed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`reapply-erasures: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
