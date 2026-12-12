/**
 * Bootstrap Store - Persistence layer for bootstrap run records.
 *
 * Records configuration state in the install_bootstrap_runs table.
 * Uses an in-memory fallback when the database is not yet configured
 * (since database is one of the steps being configured).
 */

import { withPlatformScope } from '@proctira/database';

import type { BootstrapRunRecord, BootstrapStep, InstallAuditEvent } from './types';

/**
 * Interface for persisting bootstrap run records.
 * Implementations can use database or in-memory storage.
 */
export interface BootstrapStore {
  /** Create a new bootstrap run record */
  createRun(run: BootstrapRunRecord): Promise<void>;
  /** Update an existing bootstrap run record */
  updateRun(id: string, updates: Partial<BootstrapRunRecord>): Promise<void>;
  /** Get the latest bootstrap run */
  getLatestRun(): Promise<BootstrapRunRecord | null>;
  /** Get a specific run by ID */
  getRun(id: string): Promise<BootstrapRunRecord | null>;
  /** PRC-L569: append one configure/finalize audit event (append-only ledger). */
  appendEvent?(event: InstallAuditEvent): Promise<void>;
}

/**
 * In-memory implementation of BootstrapStore.
 * Used during the bootstrap process before the database is configured,
 * and for testing purposes.
 */
export class InMemoryBootstrapStore implements BootstrapStore {
  private runs: Map<string, BootstrapRunRecord> = new Map();
  private events: InstallAuditEvent[] = [];

  async createRun(run: BootstrapRunRecord): Promise<void> {
    this.runs.set(run.id, { ...run });
  }

  async updateRun(id: string, updates: Partial<BootstrapRunRecord>): Promise<void> {
    const existing = this.runs.get(id);
    if (!existing) {
      throw new Error(`Bootstrap run not found: ${id}`);
    }
    this.runs.set(id, { ...existing, ...updates });
  }

  async getLatestRun(): Promise<BootstrapRunRecord | null> {
    let latest: BootstrapRunRecord | null = null;
    for (const run of this.runs.values()) {
      if (!latest || run.startedAt > latest.startedAt) {
        latest = run;
      }
    }
    return latest;
  }

  async getRun(id: string): Promise<BootstrapRunRecord | null> {
    return this.runs.get(id) ?? null;
  }

  async appendEvent(event: InstallAuditEvent): Promise<void> {
    this.events.push({ ...event });
  }

  /** PRC-L569: all audit events in append order (for testing) */
  getAllEvents(): InstallAuditEvent[] {
    return this.events.map((e) => ({ ...e }));
  }

  /** Get all runs (for testing) */
  getAllRuns(): BootstrapRunRecord[] {
    return Array.from(this.runs.values());
  }

  /** Clear all runs (for testing) */
  clear(): void {
    this.runs.clear();
    this.events = [];
  }
}

/**
 * Database-backed implementation of BootstrapStore.
 * Stores records in the install_bootstrap_runs table (db/sql/372).
 *
 * PRC-M626: rows hold redacted adapter configs plus secret references only; the
 * table's CHECK refuses a plain password, key or URL credential.
 *
 * Note: This is used after the database step is configured.
 * Before that, InMemoryBootstrapStore is used.
 */
type RunRow = {
  id: string;
  status: string;
  completed_steps: unknown;
  adapter_configs: unknown;
  secret_refs: unknown;
  started_at: string | Date;
  completed_at: string | Date | null;
  error: string | null;
  started_by: string | null;
  started_ip: string | null;
  started_user_agent: string | null;
  completed_by: string | null;
  completed_ip: string | null;
  completed_user_agent: string | null;
};

/** JSONB arrives parsed from node-pg; TEXT (older drivers/tests) arrives as a string. */
function json<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapRow(row: RunRow): BootstrapRunRecord {
  return {
    id: row.id,
    status: row.status as BootstrapRunRecord['status'],
    completedSteps: json<BootstrapStep[]>(row.completed_steps, []),
    adapterConfigs: json<Record<BootstrapStep, unknown>>(
      row.adapter_configs,
      {} as Record<BootstrapStep, unknown>,
    ),
    secretRefs: json<Record<string, string>>(row.secret_refs, {}),
    startedAt: iso(row.started_at),
    completedAt: row.completed_at ? iso(row.completed_at) : undefined,
    error: row.error ?? undefined,
    startedBy: row.started_by ?? undefined,
    startedIp: row.started_ip,
    startedUserAgent: row.started_user_agent,
    completedBy: row.completed_by ?? undefined,
    completedIp: row.completed_ip,
    completedUserAgent: row.completed_user_agent,
  };
}

const RUN_COLUMNS =
  'id, status, completed_steps, adapter_configs, secret_refs, started_at, completed_at, error, ' +
  'started_by, started_ip, started_user_agent, completed_by, completed_ip, completed_user_agent';

export class DatabaseBootstrapStore implements BootstrapStore {
  constructor(private readonly query: <T>(sql: string, params?: unknown[]) => Promise<T[]>) {}

  async createRun(run: BootstrapRunRecord): Promise<void> {
    await this.query(
      `INSERT INTO install_bootstrap_runs
         (id, status, completed_steps, adapter_configs, secret_refs, started_at, completed_at, error,
          started_by, started_ip, started_user_agent)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11)`,
      [
        run.id,
        run.status,
        JSON.stringify(run.completedSteps),
        JSON.stringify(run.adapterConfigs),
        JSON.stringify(run.secretRefs ?? {}),
        run.startedAt,
        run.completedAt ?? null,
        run.error ?? null,
        run.startedBy ?? null,
        run.startedIp ?? null,
        run.startedUserAgent ?? null,
      ],
    );
  }

  async updateRun(id: string, updates: Partial<BootstrapRunRecord>): Promise<void> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (updates.status !== undefined) {
      setClauses.push(`status = $${paramIndex++}`);
      params.push(updates.status);
    }
    if (updates.completedSteps !== undefined) {
      setClauses.push(`completed_steps = $${paramIndex++}::jsonb`);
      params.push(JSON.stringify(updates.completedSteps));
    }
    if (updates.adapterConfigs !== undefined) {
      setClauses.push(`adapter_configs = $${paramIndex++}::jsonb`);
      params.push(JSON.stringify(updates.adapterConfigs));
    }
    if (updates.secretRefs !== undefined) {
      setClauses.push(`secret_refs = $${paramIndex++}::jsonb`);
      params.push(JSON.stringify(updates.secretRefs));
    }
    if (updates.completedAt !== undefined) {
      setClauses.push(`completed_at = $${paramIndex++}`);
      params.push(updates.completedAt);
    }
    if (updates.error !== undefined) {
      setClauses.push(`error = $${paramIndex++}`);
      params.push(updates.error);
    }
    if (updates.completedBy !== undefined) {
      setClauses.push(`completed_by = $${paramIndex++}`);
      params.push(updates.completedBy);
      setClauses.push(`completed_ip = $${paramIndex++}`);
      params.push(updates.completedIp ?? null);
      setClauses.push(`completed_user_agent = $${paramIndex++}`);
      params.push(updates.completedUserAgent ?? null);
    }

    if (setClauses.length === 0) return;

    params.push(id);
    await this.query(
      `UPDATE install_bootstrap_runs SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`,
      params,
    );
  }

  async getLatestRun(): Promise<BootstrapRunRecord | null> {
    const rows = await this.query<RunRow>(
      `SELECT ${RUN_COLUMNS}
       FROM install_bootstrap_runs
       ORDER BY started_at DESC
       LIMIT 1`,
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async appendEvent(event: InstallAuditEvent): Promise<void> {
    await this.query(
      `INSERT INTO install_bootstrap_events
         (id, run_id, action, step, outcome, actor, ip, user_agent, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        event.id,
        event.runId,
        event.action,
        event.step,
        event.outcome,
        event.actor,
        event.ip,
        event.userAgent,
        event.detail,
        event.createdAt,
      ],
    );
  }

  async getRun(id: string): Promise<BootstrapRunRecord | null> {
    const rows = await this.query<RunRow>(
      `SELECT ${RUN_COLUMNS}
       FROM install_bootstrap_runs
       WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }
}

/**
 * PRC-M626: the Postgres bootstrap store. install_bootstrap_runs is platform
 * scoped (no tenant), so every statement runs under withPlatformScope.
 * Pass it to the install plugin as `store` once the database exists.
 */
export function createPgBootstrapStore(
  pool: Parameters<typeof withPlatformScope>[0],
): DatabaseBootstrapStore {
  return new DatabaseBootstrapStore(async <T>(sql: string, params?: unknown[]) =>
    withPlatformScope(pool, async (client) => (await client.query(sql, params)).rows as T[]),
  );
}
