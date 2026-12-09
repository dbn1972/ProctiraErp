/**
 * AIT-T10-009: retention of consent records (decision D5: "Consent records life of
 * relationship + 3 years", a configurable default; DPDP s.8(7) erase once the purpose is
 * served).
 *
 * parent_consents / student_consents are append-only, so the delete runs in the SECURITY
 * DEFINER function privacy_purge_expired_consents (db/sql/350): it deletes the consent rows
 * of a tenant's students whose relationship ended (no ENROLLED enrolment; the later of the
 * last exited_at and students.deleted_at) more than CONSENT_RETENTION_YEARS ago, and skips
 * every legal hold (tenant, student subject, guardian subject). This module sweeps tenant by
 * tenant, one sweeper per tenant across gateway replicas (transaction advisory lock), and
 * reports counts only.
 */
import { withPgTenant, withPlatformScope, type PgPoolWithConnect } from '@proctira/database';
export const DEFAULT_CONSENT_RETENTION_YEARS = 3;
export const DEFAULT_CONSENT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Students per definer call; the sweep repeats the call until nothing is left. */
const STUDENTS_PER_CALL = 500;
/** Upper bound on calls per tenant per sweep (500 × 200 = 100k students). */
const MAX_CALLS_PER_TENANT = 200;
/** CONSENT_RETENTION_YEARS (default 3); a non-positive or non-integer value throws. */
export function readConsentRetentionYears(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['CONSENT_RETENTION_YEARS']?.trim();
  if (!raw) return DEFAULT_CONSENT_RETENTION_YEARS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`CONSENT_RETENTION_YEARS must be a positive integer (got ${raw})`);
  }
  return n;
}
export interface ConsentRetentionResult {
  years: number;
  tenants: number;
  /** Tenants another replica was sweeping (advisory lock taken). */
  busyTenants: number;
  deleted: number;
  failures: Array<{ tenantId: string; error: string }>;
}
export async function purgeExpiredConsentRecords(
  pool: PgPoolWithConnect,
  options: { years?: number; studentsPerCall?: number } = {},
): Promise<ConsentRetentionResult> {
  const years = options.years ?? readConsentRetentionYears();
  const perCall = options.studentsPerCall ?? STUDENTS_PER_CALL;
  const tenants = await withPlatformScope(pool, async (client) => {
    const res = await client.query(`SELECT id::text AS id FROM tenants ORDER BY id`);
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
  const result: ConsentRetentionResult = {
    years,
    tenants: tenants.length,
    busyTenants: 0,
    deleted: 0,
    failures: [],
  };
  for (const tenantId of tenants) {
    try {
      const outcome = await withPgTenant(pool, tenantId, async (client) => {
        const lock = await client.query(
          `SELECT pg_try_advisory_xact_lock(hashtext('proctira:consent-retention:' || $1)) AS ok`,
          [tenantId],
        );
        if (!(lock.rows[0] as { ok?: boolean } | undefined)?.ok) return 'busy' as const;
        let total = 0;
        for (let call = 0; call < MAX_CALLS_PER_TENANT; call += 1) {
          const res = await client.query(`SELECT privacy_purge_expired_consents($1, $2) AS n`, [
            years,
            perCall,
          ]);
          const n = Number((res.rows[0] as { n?: number | string } | undefined)?.n ?? 0);
          total += n;
          if (n === 0) break;
        }
        return total;
      });
      // Counted only after the tenant's transaction committed.
      if (outcome === 'busy') result.busyTenants += 1;
      else result.deleted += outcome;
    } catch (err) {
      result.failures.push({ tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
export interface ConsentRetentionScheduler {
  start(): void;
  stop(): void;
  runOnce(): Promise<ConsentRetentionResult | null>;
}
/** In-process daily sweep, as the communication retention scheduler does. */
export function createConsentRetentionScheduler(options: {
  pool: PgPoolWithConnect;
  years?: number;
  intervalMs?: number;
  logger?: {
    info(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}): ConsentRetentionScheduler {
  const years = options.years ?? readConsentRetentionYears();
  const intervalMs = Math.max(1000, options.intervalMs ?? DEFAULT_CONSENT_RETENTION_INTERVAL_MS);
  let timer: NodeJS.Timeout | null = null;
  let inFlight = false;
  const runOnce = async () => {
    if (inFlight) return null;
    inFlight = true;
    try {
      const r = await purgeExpiredConsentRecords(options.pool, { years });
      const summary = { ...r, failures: r.failures.length };
      if (r.failures.length > 0) {
        options.logger?.error(
          { ...summary, failed: r.failures },
          'consent retention sweep had failures',
        );
      } else {
        options.logger?.info(summary, 'consent retention sweep complete');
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
            'consent retention sweep failed',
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
