/**
 * Outbox probe: rows written into transactional_outbox the way the domain
 * writers do (runtime role, tenant GUC bound, same columns as PgOutboxStore
 * .enqueue, dispatch mode 'dispatch'), relayed by the gateway's own
 * OutboxRelay to RabbitMQ (exchange proctira.events, routing key
 * tenant.<id>.<event type>). A test queue bound to the probe event type
 * counts deliveries per outbox id through the RabbitMQ management API (its
 * port stays direct, outside toxiproxy). Event type aitest.t08.probe has no
 * other consumer.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';

import { stackDbUrls, stackSecrets, type StackState } from '../../foundation/index.js';

export const PROBE_EVENT = 'aitest.t08.probe';
export const PROBE_QUEUE = 'aitest-t08-outbox-probe';
const EXCHANGE = 'proctira.events';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ProbeRow {
  id: string;
  status: string;
  attempts: number;
  last_error: string | null;
}

export interface OutboxVerdict {
  written: number;
  published: number;
  /** Rows the relay gave up on (status failed): need an operator redrive. */
  failed: ProbeRow[];
  stillPending: ProbeRow[];
  /** Outbox ids delivered to the probe queue, with counts. */
  delivered: Map<string, number>;
  notDelivered: string[];
  duplicateDeliveries: number;
}

/** Pure: combines DB status and queue deliveries for the written ids. */
export function outboxVerdict(
  written: readonly string[],
  rows: readonly ProbeRow[],
  deliveries: readonly string[],
): OutboxVerdict {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const delivered = new Map<string, number>();
  for (const id of deliveries) delivered.set(id, (delivered.get(id) ?? 0) + 1);
  const mine = written.map((id) => byId.get(id)).filter((r): r is ProbeRow => !!r);
  return {
    written: written.length,
    published: mine.filter((r) => r.status === 'published').length,
    failed: mine.filter((r) => r.status === 'failed'),
    stillPending: mine.filter((r) => r.status === 'pending' || r.status === 'processing'),
    delivered,
    notDelivered: written.filter((id) => !delivered.has(id)),
    duplicateDeliveries: [...delivered.entries()]
      .filter(([id]) => written.includes(id))
      .reduce((n, [, c]) => n + Math.max(0, c - 1), 0),
  };
}

export class OutboxProbe {
  readonly written: string[] = [];
  private readonly deliveries: string[] = [];
  constructor(
    private readonly s: StackState,
    private readonly tenantId: string,
  ) {}

  private mgmt(path: string, init: RequestInit = {}): Promise<Response> {
    const auth = Buffer.from(`proctira:${stackSecrets(this.s).rabbitPassword}`).toString('base64');
    return fetch(`http://127.0.0.1:${this.s.ports.rabbitmqMgmt}/api${path}`, {
      ...init,
      headers: {
        authorization: `Basic ${auth}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** Declares and binds the probe queue (idempotent). The exchange exists once a relay connected. */
  async setup(): Promise<void> {
    const q = encodeURIComponent(PROBE_QUEUE);
    const r1 = await this.mgmt(`/queues/%2F/${q}`, {
      method: 'PUT',
      body: JSON.stringify({ durable: true, auto_delete: false }),
    });
    if (!r1.ok) throw new Error(`declare probe queue -> HTTP ${r1.status}`);
    const r2 = await this.mgmt(`/bindings/%2F/e/${encodeURIComponent(EXCHANGE)}/q/${q}`, {
      method: 'POST',
      body: JSON.stringify({ routing_key: `tenant.*.${PROBE_EVENT}` }),
    });
    if (!r2.ok) throw new Error(`bind probe queue -> HTTP ${r2.status}`);
  }

  /** Writes n probe rows; returns how many committed (0 when Postgres is unreachable). */
  async write(n: number, tag: string): Promise<number> {
    const c = new pg.Client({
      connectionString: stackDbUrls(this.s).runtime,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    const ids = Array.from({ length: n }, () => randomUUID());
    try {
      await c.connect();
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.current_tenant_id', $1, true)`,
        [this.tenantId],
      );
      for (const id of ids) {
        await c.query(
          `INSERT INTO transactional_outbox (id, tenant_id, aggregate_type, aggregate_id, event_type,
             payload, metadata, status, attempts, available_at, created_at)
           VALUES ($1, $2, 'aitest_t08_probe', $3, $4, $5::jsonb, '{}'::jsonb, 'pending', 0, now(), now())`,
          [id, this.tenantId, tag, PROBE_EVENT, JSON.stringify({ tag, synthetic: true })],
        );
      }
      await c.query('COMMIT');
      this.written.push(...ids);
      return n;
    } catch {
      return 0;
    } finally {
      await c.end().catch(() => undefined);
    }
  }

  async rows(): Promise<ProbeRow[]> {
    if (this.written.length === 0) return [];
    const c = new pg.Client({ connectionString: stackDbUrls(this.s).bootstrap });
    await c.connect();
    try {
      const r = await c.query<ProbeRow>(
        `SELECT id::text, status, attempts, last_error FROM transactional_outbox WHERE id = ANY($1::uuid[])`,
        [this.written],
      );
      return r.rows;
    } finally {
      await c.end();
    }
  }

  /** Pulls (and acks) every message currently in the probe queue. */
  async drainQueue(): Promise<void> {
    for (;;) {
      const r = await this.mgmt(`/queues/%2F/${encodeURIComponent(PROBE_QUEUE)}/get`, {
        method: 'POST',
        body: JSON.stringify({ count: 500, ackmode: 'ack_requeue_false', encoding: 'auto' }),
      });
      if (!r.ok) throw new Error(`probe queue get -> HTTP ${r.status}`);
      const msgs = (await r.json()) as Array<{
        properties?: { message_id?: string; headers?: Record<string, unknown> };
      }>;
      for (const m of msgs) {
        const id = String(m.properties?.headers?.['x-outbox-id'] ?? m.properties?.message_id ?? '');
        if (id) this.deliveries.push(id);
      }
      if (msgs.length < 500) return;
    }
  }

  /** Waits until every written row left pending/processing (or the deadline), then drains the queue. */
  async settle(timeoutMs: number): Promise<{ verdict: OutboxVerdict; waitedMs: number }> {
    const started = Date.now();
    let rows = await this.rows();
    while (Date.now() - started < timeoutMs) {
      if (!rows.some((r) => r.status === 'pending' || r.status === 'processing')) break;
      await sleep(2_000);
      rows = await this.rows();
    }
    await sleep(1_000);
    await this.drainQueue();
    return {
      verdict: outboxVerdict(this.written, rows, this.deliveries),
      waitedMs: Date.now() - started,
    };
  }

  reset(): void {
    this.written.length = 0;
    this.deliveries.length = 0;
  }
}
