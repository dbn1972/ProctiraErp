/**
 * PRC-M212: retention of outbound webhook delivery payloads (owner decision 2026-11-21:
 * delete payloads after 90 days and keep the delivery metadata).
 *
 * Clears `developer_portal_webhook_deliveries.payload` (to the column default `{}`) on rows
 * created more than WEBHOOK_PAYLOAD_RETENTION_DAYS ago, tenant by tenant, in bounded batches.
 * The row itself stays: id, webhook, event, status, http_status, attempts and timestamps are
 * delivery metadata. Retries are unaffected: a queued attempt carries its own body
 * (WebhookDeliveryJobPayload), and backoff ends long before the cutoff. Legal hold wins (D5,
 * PRC-M203): a tenant with `tenants.legal_hold` or an active tenant-scope hold is skipped, as
 * the communication-log sweep does. One sweeper per tenant at a time across gateway replicas
 * (transaction advisory lock). Reports counts only.
 */
import { withPgTenant, withPlatformScope, type PgPoolWithConnect } from '@proctira/database';
export const DEFAULT_WEBHOOK_PAYLOAD_RETENTION_DAYS = 90;
export const DEFAULT_WEBHOOK_PAYLOAD_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BATCH = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** WEBHOOK_PAYLOAD_RETENTION_DAYS (default 90); a non-positive or non-integer value throws. */
export function readWebhookPayloadRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['WEBHOOK_PAYLOAD_RETENTION_DAYS']?.trim();
  if (!raw) return DEFAULT_WEBHOOK_PAYLOAD_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`WEBHOOK_PAYLOAD_RETENTION_DAYS must be a positive integer (got ${raw})`);
  }
  return n;
}
export function webhookPayloadRetentionCutoff(days: number, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * DAY_MS);
}
/** $1 tenant, $2 cutoff, $3 batch. Only rows that still carry a payload are touched. */
const CLEAR_PAYLOADS_SQL = `UPDATE developer_portal_webhook_deliveries
     SET payload = '{}'::jsonb
   WHERE id IN (
     SELECT id FROM developer_portal_webhook_deliveries
      WHERE tenant_id = $1::uuid AND created_at < $2 AND payload <> '{}'::jsonb
      LIMIT $3)`;
export interface WebhookPayloadRetentionResult {
  cutoff: string;
  tenants: number;
  heldTenants: number;
  /** Tenants another replica was sweeping (advisory lock taken). */
  busyTenants: number;
  /** Delivery rows whose payload was cleared. */
  cleared: number;
  failures: Array<{ tenantId: string; error: string }>;
}
function rowCount(res: unknown): number {
  return Number((res as { rowCount?: number | null }).rowCount ?? 0);
}
export async function purgeExpiredWebhookPayloads(
  pool: PgPoolWithConnect,
  options: {
    days?: number;
    now?: Date;
    batchSize?: number;
    /** Sweep only these existing tenants (a one-tenant rerun or a live test); default all. */
    tenantIds?: readonly string[];
  } = {},
): Promise<WebhookPayloadRetentionResult> {
  const days = options.days ?? readWebhookPayloadRetentionDays();
  const cutoff = webhookPayloadRetentionCutoff(days, options.now);
  const batch = options.batchSize ?? BATCH;
  const only = options.tenantIds ? [...options.tenantIds] : null;
  const tenants = await withPlatformScope(pool, async (client) => {
    const res = await client.query(
      `SELECT id::text AS id FROM tenants WHERE $1::uuid[] IS NULL OR id = ANY ($1::uuid[]) ORDER BY id`,
      [only],
    );
    return (res.rows as Array<{ id: string }>).map((r) => r.id);
  });
  const result: WebhookPayloadRetentionResult = {
    cutoff: cutoff.toISOString(),
    tenants: tenants.length,
    heldTenants: 0,
    busyTenants: 0,
    cleared: 0,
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
          `SELECT pg_try_advisory_xact_lock(hashtext('proctira:webhook-payload-retention:' || $1)) AS ok`,
          [tenantId],
        );
        if (!(lock.rows[0] as { ok?: boolean } | undefined)?.ok) return 'busy' as const;
        let total = 0;
        for (;;) {
          const n = rowCount(await client.query(CLEAR_PAYLOADS_SQL, [tenantId, cutoff, batch]));
          total += n;
          if (n < batch) break;
        }
        return total;
      });
      if (outcome === 'held') result.heldTenants += 1;
      else if (outcome === 'busy') result.busyTenants += 1;
      // Counted only after the tenant's transaction committed.
      else result.cleared += outcome;
    } catch (err) {
      result.failures.push({ tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
export interface WebhookPayloadRetentionScheduler {
  start(): void;
  stop(): void;
  runOnce(): Promise<WebhookPayloadRetentionResult | null>;
}
/** In-process daily sweep, as the communication retention scheduler does. */
export function createWebhookPayloadRetentionScheduler(options: {
  pool: PgPoolWithConnect;
  days?: number;
  intervalMs?: number;
  logger?: {
    info(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}): WebhookPayloadRetentionScheduler {
  const days = options.days ?? readWebhookPayloadRetentionDays();
  const intervalMs = Math.max(
    1000,
    options.intervalMs ?? DEFAULT_WEBHOOK_PAYLOAD_RETENTION_INTERVAL_MS,
  );
  let timer: NodeJS.Timeout | null = null;
  let inFlight = false;
  const runOnce = async () => {
    if (inFlight) return null;
    inFlight = true;
    try {
      const r = await purgeExpiredWebhookPayloads(options.pool, { days });
      const summary = { ...r, failures: r.failures.length };
      if (r.failures.length > 0) {
        options.logger?.error(
          { ...summary, failed: r.failures },
          'webhook payload retention sweep had failures',
        );
      } else {
        options.logger?.info(summary, 'webhook payload retention sweep complete');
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
            'webhook payload retention sweep failed',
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
