/**
 * PRC-M496 live proof: the back-dating window persists in the tenant-scoped document store and
 * another tenant cannot read it. Skipped without DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';

import { getSharedPgPool } from '@proctira/database';
import { ensurePgTestTenant } from '@proctira/database/test-fixtures';
import { requireLiveDatabaseUrl } from '@proctira/testing/live-database';
import { describe, expect, it } from 'vitest';

import { PgAttendanceSettingsStore } from './attendance-settings.js';

const DATABASE_URL = requireLiveDatabaseUrl({ suite: 'attendance-settings.live.test' });
const pool = DATABASE_URL ? getSharedPgPool(DATABASE_URL) : null;
const live = Boolean(DATABASE_URL) && pool !== null;

describe('PgAttendanceSettingsStore (live) — PRC-M496', () => {
  it.skipIf(!live)('round-trips the window and keeps it inside the tenant', async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await ensurePgTestTenant(pool!, tenantA);
    await ensurePgTestTenant(pool!, tenantB);
    const store = new PgAttendanceSettingsStore(pool!);

    expect(await store.get(tenantA)).toBeNull();
    await store.put({
      tenantId: tenantA,
      backdatingWindowDays: 7,
      updatedAt: '2026-11-11T00:00:00.000Z',
      updatedBy: 'principal-user',
    });
    expect(await store.get(tenantA)).toMatchObject({ tenantId: tenantA, backdatingWindowDays: 7 });
    expect(await store.get(tenantB)).toBeNull();

    await store.put({
      tenantId: tenantA,
      backdatingWindowDays: null,
      updatedAt: '2026-11-12T00:00:00.000Z',
      updatedBy: 'principal-user',
    });
    expect((await store.get(tenantA))?.backdatingWindowDays).toBeNull();
  });
});
