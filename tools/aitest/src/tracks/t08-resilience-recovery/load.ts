/**
 * Steady background traffic for the drills: marked writes over both gateways
 * (each marker is also the request's Idempotency-Key), plus a health sampler.
 * Every request is logged into the ledger with its phase, status or transport
 * error, latency and request id, so loss and duplicates are measured after
 * recovery (ledger.ts) and error bodies are checked (graceful.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ApiClient,
  keycloakPasswordGrant,
  type ApiResponse,
  type StackState,
} from '../../foundation/index.js';

import type { LedgerEntry, NetError, Phase } from './ledger.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Client timeout of the load writers. The gateway's own worst case for a
 * request blocked on Postgres is pool acquisition (PG_POOL_CONNECTION_TIMEOUT_MS,
 * 10 s) plus one query (PG_QUERY_TIMEOUT_MS / PG_STATEMENT_TIMEOUT_MS, 30 s),
 * packages/shared/database/src/pg-pool.ts; a request still unanswered after
 * 45 s is a hang.
 */
export const CLIENT_TIMEOUT_MS = 45_000;

/** Keycloak password-grant tokens per aitest user, refreshed ahead of expiry; a failed refresh keeps the old token. */
export class KeycloakTokens {
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  constructor(private readonly s: StackState) {}

  async refresh(user: string): Promise<string> {
    const t = await keycloakPasswordGrant(this.s, user);
    this.cache.set(user, { token: t.accessToken, expiresAt: Date.now() + t.expiresIn * 1000 });
    return t.accessToken;
  }

  /** Fresh tokens for every user (call before a fault so they outlive it). */
  async refreshAll(users: readonly string[]): Promise<void> {
    for (const u of users) await this.refresh(u);
  }

  async get(user: string): Promise<string> {
    const c = this.cache.get(user);
    if (c && c.expiresAt - Date.now() > 60_000) return c.token;
    try {
      return await this.refresh(user);
    } catch (err) {
      if (c) return c.token;
      throw err;
    }
  }

  /** Remaining lifetime of the cached token (ms), 0 when none. */
  ttl(user: string): number {
    const c = this.cache.get(user);
    return c ? Math.max(0, c.expiresAt - Date.now()) : 0;
  }
}

/** Password of an aitest Keycloak user, from the stack's keycloak-users.tsv (mode 600). Never logged. */
export function keycloakPassword(
  s: StackState,
  prefix: string,
): { username: string; password: string } {
  const rows = readFileSync(join(s.projectDir, 'keycloak-users.tsv'), 'utf8').split('\n').slice(1);
  for (const l of rows) {
    const [username = '', , , , password = ''] = l.split('\t');
    if (username.startsWith(`${prefix}@`)) return { username, password };
  }
  throw new Error(`no Keycloak user ${prefix} in keycloak-users.tsv`);
}

export function classifyNetError(err: unknown): NetError {
  const e = err as {
    name?: string;
    cause?: { code?: string; name?: string; message?: string };
    message?: string;
  };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  const code = e?.cause?.code ?? '';
  if (code === 'ECONNREFUSED') return 'refused';
  if (['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'UND_ERR_CLOSED'].includes(code)) return 'reset';
  if (/other side closed|socket hang up|terminated/i.test(e?.cause?.message ?? e?.message ?? ''))
    return 'reset';
  return 'other';
}

export interface WriteKind {
  kind: string;
  /** aitest Keycloak user prefix (e.g. uat-tenant-admin). */
  user: string;
  /** Table and text column that hold the marker, tenant S. */
  table: string;
  column: string;
  send(api: ApiClient, marker: string): Promise<ApiResponse>;
}

export interface Exchange {
  status: number;
  error?: NetError;
  ms: number;
  requestId?: string;
  bodySnippet?: string;
  contentType?: string;
}

/** One request with transport errors folded into status 0. */
export async function exchange(call: () => Promise<ApiResponse>): Promise<Exchange> {
  const started = performance.now();
  try {
    const r = await call();
    return {
      status: r.status,
      ms: r.ms,
      ...(r.headers['x-request-id'] ? { requestId: r.headers['x-request-id'] } : {}),
      ...(r.status >= 300
        ? { bodySnippet: r.text.slice(0, 2000), contentType: r.headers['content-type'] ?? '' }
        : {}),
    };
  } catch (err) {
    return { status: 0, error: classifyNetError(err), ms: Math.round(performance.now() - started) };
  }
}

export interface HealthSample {
  gateway: number;
  path: '/health/live' | '/health/ready';
  at: number;
  status: number;
  error?: NetError;
  /** Body of a non-200 answer (first 300 characters). */
  body?: string;
}

export interface LoadOptions {
  gatewayUrls: string[];
  tokens: KeycloakTokens;
  tenantId: string;
  kinds: WriteKind[];
  runId: string;
  /** Pause between two writes of one worker. */
  intervalMs?: number;
  /** Writers per gateway. */
  perGateway?: number;
  /** Client timeout (default CLIENT_TIMEOUT_MS): a request without an answer by then is a hang. */
  timeoutMs?: number;
}

export class LoadGenerator {
  phase: Phase = 'pre';
  readonly entries: LedgerEntry[] = [];
  readonly health: HealthSample[] = [];
  private running = false;
  private loops: Promise<void>[] = [];
  private seq = 0;
  private readonly apis: ApiClient[];

  constructor(private readonly o: LoadOptions) {
    this.apis = o.gatewayUrls.map(
      (u) => new ApiClient(u, { timeoutMs: o.timeoutMs ?? CLIENT_TIMEOUT_MS }),
    );
  }

  marker(): string {
    this.seq++;
    return `aitest-t08-${this.o.runId}-${String(this.seq).padStart(5, '0')}`;
  }

  kindFor(marker: string): WriteKind {
    const n = Number(marker.slice(marker.lastIndexOf('-') + 1));
    return this.o.kinds[n % this.o.kinds.length]!;
  }

  /** Sends one marked write and logs it. */
  async write(gateway: number, marker: string, phase: Phase = this.phase): Promise<LedgerEntry> {
    const kind = this.kindFor(marker);
    const startedAt = Date.now();
    let token: string;
    try {
      token = await this.o.tokens.get(kind.user);
    } catch {
      token = '';
    }
    const api = this.apis[gateway]!.as({ token, tenantId: this.o.tenantId });
    const x = await exchange(() => kind.send(api, marker));
    const e: LedgerEntry = { marker, kind: kind.kind, gateway, phase, startedAt, ...x };
    this.entries.push(e);
    return e;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const per = this.o.perGateway ?? 2;
    for (let g = 0; g < this.apis.length; g++) {
      for (let i = 0; i < per; i++) {
        this.loops.push(
          (async () => {
            while (this.running) {
              await this.write(g, this.marker());
              await sleep(this.o.intervalMs ?? 250);
            }
          })(),
        );
      }
      this.loops.push(this.sample(g));
    }
  }

  private async sample(g: number): Promise<void> {
    const base = this.o.gatewayUrls[g]!.replace(/\/$/, '');
    while (this.running) {
      for (const path of ['/health/live', '/health/ready'] as const) {
        const at = Date.now();
        try {
          const r = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(6_000) });
          const text = await r.text();
          this.health.push({
            gateway: g,
            path,
            at,
            status: r.status,
            ...(r.status !== 200 ? { body: text.slice(0, 300) } : {}),
          });
        } catch (err) {
          this.health.push({ gateway: g, path, at, status: 0, error: classifyNetError(err) });
        }
      }
      await sleep(1_000);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
    this.loops = [];
  }

  reset(): void {
    this.entries.length = 0;
    this.health.length = 0;
    this.phase = 'pre';
  }
}

/** The marked writes used by every drill (tenant S, Keycloak users). */
export function defaultWriteKinds(studentIds: readonly string[]): WriteKind[] {
  // A replay must send the identical body (the gateway refuses a reused key
  // with a different body, 422 IDEMPOTENCY_KEY_REUSED), so the student is a
  // function of the marker.
  const studentFor = (marker: string) =>
    studentIds[Number(marker.slice(marker.lastIndexOf('-') + 1)) % studentIds.length];
  return [
    {
      kind: 'circular',
      user: 'uat-tenant-admin',
      table: 'comms_circulars',
      column: 'title',
      send: (api, marker) =>
        api.post(
          '/api/v1/communication/circulars',
          { title: marker, body: 'Resilience drill circular (synthetic).', audienceType: 'all' },
          { headers: { 'idempotency-key': marker } },
        ),
    },
    {
      kind: 'fee-invoice',
      user: 'uat-bursar',
      table: 'parent_fee_invoices',
      column: 'title',
      send: (api, marker) =>
        api.post(
          '/api/v1/fees/invoices',
          { studentId: studentFor(marker), title: marker, amountCents: 100 },
          { headers: { 'idempotency-key': marker } },
        ),
    },
  ];
}
