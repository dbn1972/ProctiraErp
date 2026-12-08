/**
 * AI test program t14 (mutation testing): kills surviving mutants in the RLS
 * tenant binders. An invalid tenant id must be refused before a pooled
 * connection is checked out or a transaction is opened, and the binder must
 * refuse a non-string id with its own error instead of a TypeError.
 */
import { describe, expect, it, vi } from 'vitest';

import { withPgTenant } from './pg-tenant.js';
import { bindTenantGuc, bindTenantGucPrisma } from './tenant-guc.js';

describe('t14 withPgTenant tenant id guard', () => {
  it.each(['', '   ', undefined, 7])('refuses %j before checking out a connection', async (id) => {
    const connect = vi.fn();
    const pool = { connect, query: vi.fn() };
    await expect(withPgTenant(pool as never, id as never, async () => 1)).rejects.toThrow(
      /^withPgTenant: invalid tenantId/,
    );
    expect(connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('binds a trimmed-non-empty id inside BEGIN/COMMIT on the checked-out client', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
    const pool = { connect: vi.fn().mockResolvedValue(client), query: vi.fn() };
    await expect(withPgTenant(pool, ' t1 ', async () => 'ok')).resolves.toBe('ok');
    expect(client.query.mock.calls.map((c) => c[0])).toEqual([
      'BEGIN',
      expect.stringContaining("set_config('app.tenant_id', $1, true)"),
      'COMMIT',
    ]);
    expect(client.release).toHaveBeenCalledOnce();
  });
});

describe('t14 bindTenantGuc guards', () => {
  it.each([undefined, 7, null])('refuses non-string %j with the binder error', async (id) => {
    const q = { query: vi.fn() };
    await expect(bindTenantGuc(q, id as never)).rejects.toThrow(/^bindTenantGuc: invalid tenantId/);
    const p = { $executeRawUnsafe: vi.fn() };
    await expect(bindTenantGucPrisma(p, id as never)).rejects.toThrow(
      /^bindTenantGucPrisma: invalid tenantId/,
    );
    expect(q.query).not.toHaveBeenCalled();
    expect(p.$executeRawUnsafe).not.toHaveBeenCalled();
  });
});
