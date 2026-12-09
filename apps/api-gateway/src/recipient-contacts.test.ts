/**
 * UAT X2 — SMS/OTP phone source: staff and guardian contact phones already in the
 * schema, validated as E.164 at read time, tenant-scoped (RLS GUC + tenant_id
 * predicate), fail closed, and never logged.
 */
import { describe, expect, it } from 'vitest';

import type { PgQueryable } from '@proctira/database';

import {
  createNotificationContactResolver,
  createRecipientPhoneLookup,
  pgRecipientPhoneSources,
  toE164,
} from './recipient-contacts.js';

const TENANT_A = '550e8400-e29b-41d4-a716-446655440000';
const STAFF_USER = '7d0c5a3e-1f2b-4c3d-9e8f-0a1b2c3d4e5f';
const PARENT_USER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

interface FakeDb extends PgQueryable {
  calls: Array<[string, unknown[] | undefined]>;
}

function fakeDb(answers: { staff?: unknown[]; guardian?: unknown[]; error?: Error }): FakeDb {
  const calls: FakeDb['calls'] = [];
  return {
    calls,
    query: async (text: string, values?: unknown[]) => {
      calls.push([text, values]);
      if (text.includes('set_config')) return { rows: [] };
      if (answers.error) throw answers.error;
      if (text.includes('FROM staff')) {
        return { rows: (answers.staff ?? []).map((phone) => ({ phone })) };
      }
      if (text.includes('parent_child_links')) {
        return { rows: (answers.guardian ?? []).map((phone) => ({ phone })) };
      }
      return { rows: [] };
    },
  };
}

const dataCalls = (db: FakeDb) => db.calls.filter(([sql]) => !sql.includes('set_config'));

describe('toE164', () => {
  it('normalises spaces, hyphens, dots and brackets', () => {
    expect(toE164('+91 90000 10001')).toBe('+919000010001');
    expect(toE164('+91-(900)-001.0001')).toBe('+919000010001');
  });

  it('rejects national numbers, bad country codes, short values and non-strings', () => {
    for (const raw of ['9000010001', '+0123456789', '+12', 'abc', '', undefined, null, 42]) {
      expect(toE164(raw), String(raw)).toBeNull();
    }
  });
});

describe('createRecipientPhoneLookup over the Postgres sources', () => {
  it('returns the staff contact phone, bound to the tenant', async () => {
    const db = fakeDb({ staff: ['+91 90000 10001'] });
    const lookup = createRecipientPhoneLookup({ sources: pgRecipientPhoneSources(db) });
    await expect(lookup(TENANT_A, STAFF_USER)).resolves.toBe('+919000010001');

    const [bind] = db.calls;
    expect(bind?.[0]).toContain('set_config');
    expect(bind?.[1]).toEqual([TENANT_A]);
    const [staffQuery] = dataCalls(db);
    expect(staffQuery?.[0]).toContain('tenant_id = $1');
    expect(staffQuery?.[1]?.slice(0, 2)).toEqual([TENANT_A, STAFF_USER]);
  });

  it('does not query staff for a non-UUID user id', async () => {
    const db = fakeDb({ staff: ['+919000010001'] });
    const lookup = createRecipientPhoneLookup({ sources: pgRecipientPhoneSources(db) });
    await expect(lookup(TENANT_A, 'not-a-uuid')).resolves.toBeNull();
    expect(dataCalls(db).some(([sql]) => sql.includes('FROM staff'))).toBe(false);
  });

  it('falls back to the guardian contact phone matched by the login email', async () => {
    const db = fakeDb({ guardian: ['+91 90000 30001'] });
    const lookup = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(db),
      findUserEmail: async () => 'Parent@X.test',
    });
    await expect(lookup(TENANT_A, PARENT_USER)).resolves.toBe('+919000030001');
    const guardianQuery = dataCalls(db).find(([sql]) => sql.includes('parent_child_links'));
    expect(guardianQuery?.[0]).toContain("l.status = 'active'");
    expect(guardianQuery?.[1]).toEqual([TENANT_A, PARENT_USER, 'Parent@X.test']);
  });

  it('does not query guardians without a login email', async () => {
    const db = fakeDb({ guardian: ['+919000030001'] });
    const lookup = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(db),
      findUserEmail: async () => null,
    });
    await expect(lookup(TENANT_A, PARENT_USER)).resolves.toBeNull();
    expect(dataCalls(db).some(([sql]) => sql.includes('parent_child_links'))).toBe(false);
  });

  it('fails closed on two distinct numbers, accepts one number written twice', async () => {
    const ambiguous = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(fakeDb({ guardian: ['+919000030001', '+919000030002'] })),
      findUserEmail: async () => 'p@x.test',
    });
    await expect(ambiguous(TENANT_A, PARENT_USER)).resolves.toBeNull();

    const same = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(fakeDb({ guardian: ['+919000030001', '+91 90000-30001'] })),
      findUserEmail: async () => 'p@x.test',
    });
    await expect(same(TENANT_A, PARENT_USER)).resolves.toBe('+919000030001');
  });

  it('treats a stored value that is not E.164 as no phone', async () => {
    const lookup = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(fakeDb({ staff: ['90000 10001'], guardian: ['call me'] })),
      findUserEmail: async () => 'p@x.test',
    });
    await expect(lookup(TENANT_A, STAFF_USER)).resolves.toBeNull();
  });

  it('fails closed on a query error and logs no phone digits', async () => {
    const warnings: Array<[Record<string, unknown>, string]> = [];
    const lookup = createRecipientPhoneLookup({
      sources: pgRecipientPhoneSources(fakeDb({ error: new Error('boom +919000030001') })),
      findUserEmail: async () => 'p@x.test',
      log: { warn: (obj, msg) => warnings.push([obj, msg]) },
    });
    await expect(lookup(TENANT_A, STAFF_USER)).resolves.toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    for (const [obj, msg] of warnings) {
      // The tenant uuid is logged on purpose; no other run of 7+ digits may appear.
      expect(`${JSON.stringify(obj).replace(TENANT_A, '')} ${msg}`).not.toMatch(/\d{7,}/);
      expect(obj['tenantId']).toBe(TENANT_A);
    }
  });

  it('returns null without a database', async () => {
    expect(pgRecipientPhoneSources(null)).toBeNull();
    const lookup = createRecipientPhoneLookup({ sources: null });
    await expect(lookup(TENANT_A, STAFF_USER)).resolves.toBeNull();
  });
});

describe('createNotificationContactResolver', () => {
  it('delegates phone to the lookup and email to the identity store', async () => {
    const resolver = createNotificationContactResolver({
      lookupPhone: async (tenantId, userId) =>
        tenantId === TENANT_A && userId === PARENT_USER ? '+919000030001' : null,
    });
    await expect(resolver.phone(TENANT_A, PARENT_USER)).resolves.toBe('+919000030001');
    await expect(resolver.phone(TENANT_A, STAFF_USER)).resolves.toBeNull();
    await expect(resolver.email(TENANT_A, PARENT_USER)).resolves.toBeNull();

    const withEmail = createNotificationContactResolver({
      findUser: async () => ({ email: 'p@x.test' }),
    });
    await expect(withEmail.email(TENANT_A, PARENT_USER)).resolves.toBe('p@x.test');
    await expect(withEmail.phone(TENANT_A, PARENT_USER)).resolves.toBeNull();
  });
});
