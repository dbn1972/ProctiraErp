/**
 * t10 personal-data flow audit (weekly, full stack with workers).
 *
 * Plants canary values in personal, child, health and staff fields through
 * the API, then traces them through API responses per role, report exports,
 * database sinks (audit, outbox, analytics, search, PHI at rest), RabbitMQ,
 * Kafka, object storage, backups and service logs, and drives erasure, legal
 * hold, retention and consent withdrawal. Expected behaviour comes from the
 * repository's privacy code (rules.ts, lifecycle.ts) and the DPDP duties in
 * dpdp-checklist.md. Failing cases are findings; their ids sit in
 * pending-fixes.json so the committed suite asserts only correct behaviour.
 */
import { afterAll, describe, expect, it } from 'vitest';

import { FindingsWriter, loadStackContext, ResultsRecorder } from '../../foundation/index.js';

import {
  apiPhase,
  backupPhase,
  busPhase,
  createHarness,
  databasePhase,
  enrolledErasurePhase,
  exportsPhase,
  inventoryPhase,
  lifecyclePhase,
  logsPhase,
  seedPhase,
  writeOutputs,
} from './harness.js';

const ctx = loadStackContext();
const recorder = new ResultsRecorder(ctx.outDir, 't10-personal-data-flow', { trackDir: __dirname });
const findings = new FindingsWriter(ctx.outDir, '10');
const h = createHarness(ctx, recorder, findings);

afterAll(() => {
  writeOutputs(h);
  recorder.write();
  findings.write();
});

describe('t10 personal-data flow', () => {
  it('field inventory matches the migrated schema', async () => {
    const inv = await inventoryPhase(h);
    expect(inv.entries.length).toBeGreaterThan(100);
  });

  it('plants canaries through the API', async () => {
    await seedPhase(h);
    expect(h.seed?.planted.size ?? 0).toBeGreaterThan(10);
  });

  it(
    'API responses follow the minimisation rules per role',
    async () => {
      await apiPhase(h);
    },
    30 * 60_000,
  );

  it(
    'exports follow the rules and are audited',
    async () => {
      await exportsPhase(h);
    },
    30 * 60_000,
  );

  it('database sinks hold no disallowed values', async () => {
    await databasePhase(h);
  });

  it(
    'backups refuse plaintext by default and encrypt at rest',
    async () => {
      await backupPhase(h);
    },
    20 * 60_000,
  );

  it(
    'erasure, legal hold, retention and consent follow the privacy rules',
    async () => {
      await lifecyclePhase(h);
    },
    20 * 60_000,
  );

  it(
    'erasure of an enrolled student',
    async () => {
      await enrolledErasurePhase(h);
    },
    10 * 60_000,
  );

  // After the lifecycle so the erasure/offboard jobs' messages are on the tap.
  it('events and stored objects carry no personal data', async () => {
    await busPhase(h);
  });

  it('service logs carry no personal data or secrets', () => {
    logsPhase(h);
  });

  it('no case failed (pending-fix findings are allowed)', () => {
    const fails = recorder.failures();
    expect(fails, `failing cases: ${fails.map((f) => f.caseId).join(', ')}`).toEqual([]);
  });
});
