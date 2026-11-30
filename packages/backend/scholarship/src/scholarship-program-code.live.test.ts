/**
 * PRC-M482 — live Postgres proof for the scholarship programme code column
 * (db/sql/332 column + format CHECK, db/sql/333 per-tenant unique index).
 *
 * Through the service and the Pg repository: a code is stored upper-case and
 * read back, a duplicate within the tenant is a 409 ConflictError, another
 * tenant may reuse it, and an update can set the code. A direct write of a
 * lower-case code violates the CHECK.
 *
 * Requires DATABASE_URL as proctira_app against a DB migrated through 333.
 */
import { randomUUID } from 'node:crypto';
import { ConflictError } from '@proctira/common';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { describe, expect, it } from 'vitest';
import { isPgScholarshipEnabled } from './create-scholarship-repository.js';
import { getSharedScholarshipPool, PgScholarshipRepository } from './pg-scholarship-repository.js';
import { ScholarshipService } from './scholarship-service.js';

const live = isPgScholarshipEnabled();

function programInput(name: string, code?: string) {
  return {
    name,
    ...(code !== undefined ? { code } : {}),
    applicationStartDate: '2026-01-01',
    applicationEndDate: '2026-12-31',
    totalSlots: 5,
    amountPerRecipient: 1000,
    eligibility: {},
  };
}

describe.skipIf(!live)('PRC-M482 scholarship programme code (live)', () => {
  it('stores, reads back, enforces per-tenant uniqueness and updates the code', async () => {
    const pool = getSharedScholarshipPool()!;
    const repo = new PgScholarshipRepository(pool);
    const service = new ScholarshipService(repo);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await ensurePgTestTenant(pool, tenantA);
    await ensurePgTestTenant(pool, tenantB);

    const created = await service.createProgram(tenantA, programInput('Merit', 'mer-2026'));
    expect(created.code).toBe('MER-2026');
    expect((await repo.findProgramById(created.id, tenantA))?.code).toBe('MER-2026');

    await expect(
      service.createProgram(tenantA, programInput('Merit copy', 'MER-2026')),
    ).rejects.toBeInstanceOf(ConflictError);

    const otherTenant = await service.createProgram(tenantB, programInput('Merit', 'MER-2026'));
    expect(otherTenant.code).toBe('MER-2026');

    const uncoded = await service.createProgram(tenantA, programInput('Need'));
    expect(uncoded.code).toBeNull();
    const second = await service.createProgram(tenantA, programInput('Need 2'));
    expect(second.code).toBeNull();

    const updated = await service.updateProgram(tenantA, uncoded.id, { code: 'NEED-1' });
    expect(updated.code).toBe('NEED-1');
    await expect(
      service.updateProgram(tenantA, second.id, { code: 'need-1' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('rejects a lower-case code written directly (CHECK 23514)', async () => {
    const pool = getSharedScholarshipPool()!;
    const tenantId = randomUUID();
    await ensurePgTestTenant(pool, tenantId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      await expect(
        client.query(
          `INSERT INTO scholarship_programs (
             id, tenant_id, name, application_start_date, application_end_date, total_slots,
             amount_per_recipient, amount_per_recipient_cents, currency, status, code
           ) VALUES ($1, $2, 'M482', DATE '2026-01-01', DATE '2026-12-31', 5,
                     1000, 100000, 'INR', 'open', 'lower-case')`,
          [randomUUID(), tenantId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'scholarship_programs_code_format_chk',
      });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});
