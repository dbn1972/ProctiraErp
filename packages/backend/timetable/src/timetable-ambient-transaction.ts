/**
 * PRC-L373 (owner decision 2026-11-21, topic 5 extended to timetable): one Postgres
 * transaction for a timetable mutation and its audit row.
 *
 * The timetable repository and ops store each open their own `withPgTenant` transaction per
 * call. `runInTimetableTransaction` opens one tenant transaction on a pool, and every
 * repository / ops-store call made inside `work` on the SAME pool and tenant joins it through
 * `withTimetableTenant`, as does the service's audit append. A throw anywhere in `work` rolls
 * the domain writes and the audit row back together. Same pattern as the registration stores
 * (PRC-M537, packages/backend/registration/src/pg-ambient-transaction.ts).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { withPgTenant, type PgPoolWithConnect, type PgQueryable } from '@proctira/database';

type PoolLike = PgPoolWithConnect | PgQueryable;

interface AmbientTransaction {
  pool: unknown;
  tenantId: string;
  client: PgQueryable;
}

const ambient = new AsyncLocalStorage<AmbientTransaction>();

function joinable(pool: unknown, tenantId: string): AmbientTransaction | undefined {
  const current = ambient.getStore();
  return current && current.pool === pool && current.tenantId === tenantId ? current : undefined;
}

/** `withPgTenant`, but joins the ambient timetable transaction for the same pool and tenant. */
export function withTimetableTenant<T>(
  pool: PoolLike,
  tenantId: string,
  fn: (client: PgQueryable) => Promise<T>,
): Promise<T> {
  const current = joinable(pool, tenantId);
  if (current) return fn(current.client);
  return withPgTenant(pool, tenantId, fn);
}

/** Runs `work` in one tenant transaction; any throw rolls back every joined write. */
export function runInTimetableTransaction<T>(
  pool: PoolLike,
  tenantId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (joinable(pool, tenantId)) return work();
  return withPgTenant(pool, tenantId, (client) => ambient.run({ pool, tenantId, client }, work));
}

/** The open ambient transaction client for this pool and tenant, else null. */
export function currentTimetableTransaction(pool: unknown, tenantId: string): PgQueryable | null {
  return joinable(pool, tenantId)?.client ?? null;
}

/**
 * Runs `fn` outside any ambient transaction, for work that outlives the caller's transaction
 * (background generation jobs).
 */
export function outsideTimetableTransaction<T>(fn: () => T): T {
  return ambient.exit(fn);
}
