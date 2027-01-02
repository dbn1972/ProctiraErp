/**
 * Live Postgres proof for the student bulk import at school size (T9 lane,
 * prod-readiness tests 2026-12-17).
 *
 *  - PRT-T09-5: a 5,000-row import commits in one transaction. Before the fix
 *    every create ran two statements inside one Prisma interactive transaction
 *    with the default 5,000 ms timeout, so about 400 rows and up failed with
 *    "Transaction already closed" and nothing was written.
 *  - PRT-T09-6: duplicate detection finds a name + date-of-birth match that the
 *    per-row search (first 100 hits of an ILIKE search) did not reach.
 *  - PRT-T09-7: a batch that rolls back issues no admission numbers.
 *
 * Skipped without DATABASE_URL (loud warning; CI's live gate forbids the skip).
 */
import { randomUUID } from 'node:crypto';

import { createPrismaClient, getSharedPgPool, withPgTenant } from '@proctira/database';
import type { PrismaClient } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { formatAdmissionNumber } from '../admission-number.js';
import { PrismaStudentRepository } from '../prisma-student-repository.js';

import { CoreRepositoryImportAdapter } from './core-repository-import-adapter.js';
import { ImportService } from './import-service.js';
import { InMemoryImportQueue } from './in-memory-import-queue.js';
import type { ImportStudentRow } from './types.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'prisma-student-bulk-import.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;
const describeLive = live ? describe : describe.skip;

const ROWS = 5_000;

let prisma: PrismaClient | null = null;
let service: ImportService;

function row(n: number, overrides: Partial<ImportStudentRow> = {}): ImportStudentRow {
  return {
    rowNumber: n + 1,
    firstName: `First${n}`,
    lastName: `Last${n}`,
    dateOfBirth: `2012-${String((n % 12) + 1).padStart(2, '0')}-${String((n % 28) + 1).padStart(2, '0')}`,
    gender: n % 2 === 0 ? 'F' : 'M',
    nationalId: `T09-${n}`,
    guardianName: `Guardian ${n}`,
    guardianPhone: `09${String(n).padStart(9, '0')}`,
    ...overrides,
  };
}

async function newTenant(): Promise<string> {
  const tenantId = randomUUID();
  await ensurePgTestTenant(pool!, tenantId);
  return tenantId;
}

async function counter(tenantId: string): Promise<number> {
  return withPgTenant(pool!, tenantId, async (client) => {
    const res = await client.query<{ last_value: string }>(
      `SELECT last_value::text FROM student_admission_counters WHERE tenant_id = $1::uuid`,
      [tenantId],
    );
    return Number(res.rows[0]?.last_value ?? 0);
  });
}

describeLive('student bulk import at school size (live, PRT-T09-5/6/7)', () => {
  beforeAll(() => {
    prisma = createPrismaClient({ datasourceUrl: DATABASE_URL! });
    service = new ImportService({
      studentRepository: new CoreRepositoryImportAdapter(new PrismaStudentRepository(prisma)),
      importQueue: new InMemoryImportQueue(),
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it(`commits ${ROWS} rows in one batch with admission numbers in row order (PRT-T09-5)`, async () => {
    const tenantId = await newTenant();
    const rows = Array.from({ length: ROWS }, (_, n) => row(n));
    const result = await service.processRows(tenantId, rows, { duplicateResolution: 'skip' });
    expect(result).toMatchObject({
      totalRows: ROWS,
      successCount: ROWS,
      errorCount: 0,
      duplicateCount: 0,
      transactional: true,
    });

    const stored = await withPgTenant(pool!, tenantId, async (client) => {
      const res = await client.query<{
        national_id: string;
        admission_number: string | null;
        admission_no: string | null;
      }>(
        `SELECT national_id, admission_number, custom_data->>'admissionNo' AS admission_no
             FROM students WHERE tenant_id = $1::uuid AND deleted_at IS NULL`,
        [tenantId],
      );
      return res.rows;
    });
    expect(stored).toHaveLength(ROWS);
    const byNationalId = new Map(stored.map((s) => [s.national_id, s]));
    for (let n = 0; n < ROWS; n += 1) {
      const expected = formatAdmissionNumber(n + 1);
      expect(byNationalId.get(`T09-${n}`)).toEqual({
        national_id: `T09-${n}`,
        admission_number: expected,
        admission_no: expected,
      });
    }
    expect(await counter(tenantId)).toBe(ROWS);

    // A repeated run (as when a migration is re-tried) finds every row as a duplicate.
    const again = await service.processRows(tenantId, rows, { duplicateResolution: 'skip' });
    expect(again).toMatchObject({ successCount: 0, duplicateCount: ROWS });
  }, 600_000);

  it('finds a name + date-of-birth duplicate past the first 100 same-name students (PRT-T09-6)', async () => {
    const tenantId = await newTenant();
    // 150 students share the name; only the last one has the probe's birth date.
    const sameName = Array.from({ length: 150 }, (_, n) =>
      row(n, {
        firstName: 'Asha',
        lastName: 'Rao',
        nationalId: undefined,
        dateOfBirth: n === 149 ? '2011-07-09' : '2010-01-01',
      }),
    );
    const seeded = await service.processRows(tenantId, sameName, {
      duplicateResolution: 'create',
    });
    expect(seeded.successCount).toBe(150);

    const probe = row(0, {
      firstName: ' asha ',
      lastName: 'RAO',
      nationalId: undefined,
      dateOfBirth: '2011-07-09',
    });
    const result = await service.processRows(tenantId, [probe], {
      duplicateResolution: 'skip',
      dryRun: true,
    });
    expect(result.duplicates).toEqual([
      expect.objectContaining({ rowNumber: probe.rowNumber, matchType: 'name_dob' }),
    ]);
  }, 300_000);

  it('a batch that rolls back issues no admission numbers (PRT-T09-7)', async () => {
    const tenantId = await newTenant();
    await service.processRows(tenantId, [row(0)], { duplicateResolution: 'skip' });
    expect(await counter(tenantId)).toBe(1);

    // 'create' forces the national-id duplicate in; the unique constraint aborts the batch.
    const failing = [row(1), row(2), row(0, { rowNumber: 4, firstName: 'Again' })];
    await expect(
      service.processRows(tenantId, failing, { duplicateResolution: 'create' }),
    ).rejects.toThrow(/already exists/);
    expect(await counter(tenantId)).toBe(1);
    const count = await withPgTenant(pool!, tenantId, async (client) => {
      const res = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM students WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      return Number(res.rows[0]?.n);
    });
    expect(count).toBe(1);
  }, 120_000);
});
