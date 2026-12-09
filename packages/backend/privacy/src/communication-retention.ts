/**
 * AIT-T10-008: retention of communication logs (decision D5: "Communication logs 18 months",
 * a configurable default; DPDP s.8(7) erase once the purpose is served).
 *
 * Deletes rows older than the retention period from notifications, comms_delivery_log,
 * comms_circular_acks and parent_messages, tenant by tenant, in bounded batches. Legal hold
 * wins (D5, PRC-M203): a tenant with `tenants.legal_hold` or an active tenant-scope hold is
 * skipped, and a parent message stays while its thread's student or its sender (guardian)
 * is under a subject hold. The sender check mirrors the 314 delete guard on
 * parent_messages.sender_user_id, which would otherwise raise and roll back the tenant's
 * whole sweep (REV-SEC-101).
 * One sweeper per tenant at a time across gateway replicas (transaction advisory lock).
 * Reports counts only.
 */
import { withPgTenant, withPlatformScope, type PgPoolWithConnect } from '@proctira/database';

export const DEFAULT_COMMUNICATION_RETENTION_MONTHS = 18;
export const DEFAULT_COMMUNICATION_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BATCH = 5000;

/** COMMUNICATION_RETENTION_MONTHS (default 18); a non-positive or non-integer value throws. */
export function readCommunicationRetentionMonths(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['COMMUNICATION_RETENTION_MONTHS']?.trim();
  if (!raw) return DEFAULT_COMMUNICATION_RETENTION_MONTHS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`COMMUNICATION_RETENTION_MONTHS must be a positive integer (got ${raw})`);
  }
  return n;
}

export function communicationRetentionCutoff(months: number, now: Date = new Date()): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  return cutoff;
}

/** One statement per table so each age rule is explicit. $1 tenant, $2 cutoff, $3 batch. */
const PURGES: ReadonlyArray<{ table: string; sql: string }> = [
  {
    table: 'notifications',
    sql: `DELETE FROM notifications WHERE id IN (
            SELECT id FROM notifications
             WHERE tenant_id = $1::uuid AND created_at < $2 LIMIT $3)`,
  },
  {
    table: 'comms_delivery_log',
    sql: `DELETE FROM comms_delivery_log WHERE id IN (
            SELECT id FROM comms_delivery_log
             WHERE tenant_id = $1::uuid AND queued_at < $2 LIMIT $3)`,
  },
  {
    table: 'comms_circular_acks',
    sql: `DELETE FROM comms_circular_acks WHERE id IN (
            SELECT id FROM comms_circular_acks
             WHERE tenant_id = $1::uuid AND created_at < $2 LIMIT $3)`,
  },
  {
    table: 'parent_messages',
    sql: `DELETE FROM parent_messages WHERE id IN (
            SELECT m.id FROM parent_messages m
              JOIN parent_message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
             WHERE m.tenant_id = $1::uuid AND m.created_at < $2
               AND NOT EXISTS (
                 SELECT 1 FROM privacy_legal_holds h
                  WHERE h.tenant_id = m.tenant_id AND h.active AND h.scope = 'subject'
                    AND privacy_subject_kind(h.subject_type) = 'student'
                    AND h.subject_id = t.student_id::text)
               AND NOT EXISTS (
                 SELECT 1 FROM privacy_legal_holds h
                  WHERE h.tenant_id = m.tenant_id AND h.active AND h.scope = 'subject'
                    AND privacy_subject_kind(h.subject_type) = 'guardian'
                    AND h.subject_id = m.sender_user_id)
             LIMIT $3)`,
  },
];

export const COMMUNICATION_RETENTION_TABLES = PURGES.map((p) => p.table);

export interface CommunicationRetentionResult {
  cutoff: string;
  tenants: number;
  heldTenants: number;
  /** Tenants another replica was sweeping (advisory lock taken). */
  busyTenants: number;
  deleted: Record<string, number>;
  failures: Array<{ tenantId: string; error: string }>;
}

function rowCount(res: unknown): number {
  return Number((res as { rowCount?: number | null }).rowCount ?? 0);
}

export async function purgeExpiredCommunicationLogs(
  pool: PgPoolWithConnect,
  options: {
    months?: number;
    now?: Date;
    batchSize?: number;
    /** Sweep only these existing tenants (a one-tenant rerun or a live test); default all. */
    tenantIds?: readonly string[];
  } = {},
): Promise<CommunicationRetentionResult> {
  const months = options.months ?? readCommunicationRetentionMonths();
  const cutoff = communicationRetentionCutoff(months, options.now);
  const batch = options.batchSize ?? BATCH;
  const only = options.tenantIds ? [...options.tenantIds] : null;
  const tenants = await withPlatformScope(pool, async (client) => {
    const res = await client.query(
      `SELECT id::text AS id FROM tenants WHERE $1::uuid[] IS NULL OR id = ANY ($1::uuid[]) ORDER BY id`,
      [only],
    );
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
  const result: CommunicationRetentionResult = {
    cutoff: cutoff.toISOString(),
    tenants: tenants.length,
    heldTenants: 0,
    busyTenants: 0,
    deleted: Object.fromEntries(PURGES.map((p) => [p.table, 0])),
    failures: [],
  };
  for (const tenantId of tenants) {
    try {
      const outcome = await withPgTenant(pool, tenantId, async (client) => {
        // Holds are read under the tenant GUC (privacy_legal_holds RLS is tenant-only).
        const hold = await client.query(
          `SELECT (SELECT legal_hold FROM tenants WHERE id = $1::uuid)
                  OR EXISTS (SELECT 1 FROM privacy_legal_holds
                              WHERE tenant_id = $1::uuid AND active AND scope = 'tenant') AS held`,
          [tenantId],
        );
        if ((hold.rows[0] as { held?: boolean } | undefined)?.held) return 'held' as const;
        const lock = await client.query(
          `SELECT pg_try_advisory_xact_lock(hashtext('proctira:communication-retention:' || $1)) AS ok`,
          [tenantId],
        );
        if (!(lock.rows[0] as { ok?: boolean } | undefined)?.ok) return 'busy' as const;
        const deleted: Record<string, number> = {};
        for (const purge of PURGES) {
          let total = 0;
          for (;;) {
            const n = rowCount(await client.query(purge.sql, [tenantId, cutoff, batch]));
            total += n;
            if (n < batch) break;
          }
          deleted[purge.table] = total;
        }
        return deleted;
      });
      if (outcome === 'held') result.heldTenants += 1;
      else if (outcome === 'busy') result.busyTenants += 1;
      else {
        // Counted only after the tenant's transaction committed.
        for (const [table, n] of Object.entries(outcome)) {
          result.deleted[table] = (result.deleted[table] ?? 0) + n;
        }
      }
    } catch (err) {
      result.failures.push({ tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

export interface CommunicationRetentionScheduler {
  start(): void;
  stop(): void;
  runOnce(): Promise<CommunicationRetentionResult | null>;
}

/** In-process daily sweep, as the audit retention scheduler (G-913) does. */
export function createCommunicationRetentionScheduler(options: {
  pool: PgPoolWithConnect;
  months?: number;
  intervalMs?: number;
  logger?: {
    info(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}): CommunicationRetentionScheduler {
  const months = options.months ?? readCommunicationRetentionMonths();
  const intervalMs = Math.max(
    1000,
    options.intervalMs ?? DEFAULT_COMMUNICATION_RETENTION_INTERVAL_MS,
  );
  let timer: NodeJS.Timeout | null = null;
  let inFlight = false;
  const runOnce = async () => {
    if (inFlight) return null;
    inFlight = true;
    try {
      const r = await purgeExpiredCommunicationLogs(options.pool, { months });
      const summary = { ...r, failures: r.failures.length };
      if (r.failures.length > 0) {
        options.logger?.error(
          { ...summary, failed: r.failures },
          'communication retention sweep had failures',
        );
      } else {
        options.logger?.info(summary, 'communication retention sweep complete');
      }
      return r;
    } finally {
      inFlight = false;
    }
  };
  const schedule = () => {
    timer = setTimeout(() => {
      void runOnce()
        .catch((err: unknown) =>
          options.logger?.error(
            { error: err instanceof Error ? err.message : String(err) },
            'communication retention sweep failed',
          ),
        )
        .finally(() => {
          if (timer) schedule();
        });
    }, intervalMs);
    timer.unref?.();
  };
  return {
    start() {
      if (!timer) schedule();
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    runOnce,
  };
}
