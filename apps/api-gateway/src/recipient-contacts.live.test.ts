/**
 * UAT X2 — live Postgres proof of the recipient phone lookup.
 *
 * Staff phone via `staff.user_id`, guardian phone via an active `parent_child_links`
 * row plus the guardian entry's `contactEmail`, both through the runtime role under
 * RLS. The same user ids under another tenant, a revoked link and a different email
 * resolve to no phone.
 *
 * Skips when DATABASE_URL is unset; the CI live gate provides it.
 */
import { randomUUID } from 'node:crypto';

import { getSharedPgPool, withPgTenant } from '@proctira/database';
import {
  ensurePgTestStaff,
  ensurePgTestStudent,
  ensurePgTestTenant,
} from '@proctira/database/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createRecipientPhoneLookup, pgRecipientPhoneSources } from './recipient-contacts.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeLive = DATABASE_URL ? describe : describe.skip;

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const STAFF_ID = randomUUID();
const STUDENT_ID = randomUUID();
const LINK_ID = randomUUID();
const U_STAFF = randomUUID();
const P_USER = randomUUID();
const GUARDIAN_EMAIL = 'g@a.test';

describeLive('UAT X2 recipient phone lookup (live Postgres)', () => {
  beforeAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) throw new Error('shared pg pool unavailable');
    await ensurePgTestTenant(pool, TENANT_B);
    await ensurePgTestStaff(pool, TENANT_A, STAFF_ID);
    await ensurePgTestStudent(pool, TENANT_A, STUDENT_ID);
    await withPgTenant(pool, TENANT_A, async (client) => {
      await client.query(
        `UPDATE staff SET user_id = $2::uuid, custom_data = $3::jsonb
          WHERE tenant_id = $1::uuid AND id = $4::uuid`,
        [
          TENANT_A,
          U_STAFF,
          JSON.stringify({ __profile: { contactPhone: '+91 90000 10009', status: 'ACTIVE' } }),
          STAFF_ID,
        ],
      );
      await client.query(
        `UPDATE students SET custom_data = $2::jsonb WHERE tenant_id = $1::uuid AND id = $3::uuid`,
        [
          TENANT_A,
          JSON.stringify({
            __profile: {
              guardians: [
                {
                  id: randomUUID(),
                  firstName: 'Live',
                  lastName: 'Guardian',
                  relationship: 'guardian',
                  contactEmail: GUARDIAN_EMAIL,
                  contactPhone: '+91 90000 30009',
                },
              ],
            },
          }),
          STUDENT_ID,
        ],
      );
      await client.query(
        `INSERT INTO parent_child_links
           (id, tenant_id, parent_user_id, student_id, relationship, status,
            is_primary, can_consent_medical, can_view_fees)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid, 'guardian', 'active', true, false, false)`,
        [LINK_ID, TENANT_A, P_USER, STUDENT_ID],
      );
    });
  });

  afterAll(async () => {
    const pool = getSharedPgPool();
    if (!pool) return;
    await withPgTenant(pool, TENANT_A, async (client) => {
      await client.query(`DELETE FROM parent_child_links WHERE tenant_id = $1::uuid AND id = $2`, [
        TENANT_A,
        LINK_ID,
      ]);
      await client.query(
        `UPDATE staff SET user_id = NULL, custom_data = '{}'::jsonb
          WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [TENANT_A, STAFF_ID],
      );
      await client.query(
        `UPDATE students SET custom_data = '{}'::jsonb WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [TENANT_A, STUDENT_ID],
      );
    });
  });

  function lookup(email: string | null = GUARDIAN_EMAIL) {
    return createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(getSharedPgPool()),
      findUserEmail: async () => email,
    });
  }

  it('resolves the staff contact phone linked by staff.user_id', async () => {
    await expect(lookup(null)(TENANT_A, U_STAFF)).resolves.toBe('+919000010009');
  });

  it('resolves the guardian contact phone on an actively linked student', async () => {
    await expect(lookup()(TENANT_A, P_USER)).resolves.toBe('+919000030009');
    await expect(lookup('G@A.TEST')(TENANT_A, P_USER)).resolves.toBe('+919000030009');
  });

  it('the same user ids under another tenant have no phone', async () => {
    await expect(lookup(null)(TENANT_B, U_STAFF)).resolves.toBeNull();
    await expect(lookup()(TENANT_B, P_USER)).resolves.toBeNull();
  });

  it('a different login email has no phone', async () => {
    await expect(lookup('other@a.test')(TENANT_A, P_USER)).resolves.toBeNull();
  });

  it('a revoked link has no phone', async () => {
    const pool = getSharedPgPool()!;
    await withPgTenant(pool, TENANT_A, (client) =>
      client.query(
        `UPDATE parent_child_links SET status = 'revoked' WHERE tenant_id = $1::uuid AND id = $2`,
        [TENANT_A, LINK_ID],
      ),
    );
    await expect(lookup()(TENANT_A, P_USER)).resolves.toBeNull();
  });
});
