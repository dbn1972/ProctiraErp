/**
 * Runs one drill against a live stack: load -> fault -> heal -> recovery ->
 * replay -> verification, and records its cases (drills.ts drillCaseIds).
 */
import { existsSync, readFileSync } from 'node:fs';

import pg from 'pg';

import {
  ApiClient,
  isAlive,
  stackDbUrls,
  startService,
  type NodeService,
  type ResultsRecorder,
  type StackState,
} from '../../foundation/index.js';

import type { DrillSpec } from './drills.js';
import { drillCaseIds } from './drills.js';
import { faultFor, waitContainerHealthy } from './faults.js';
import { gracefulResponse, gracefulSummary } from './graceful.js';
import {
  authMisreports,
  falseFailures,
  isAck,
  ledgerVerdict,
  sampleEntries,
  statusHistogram,
  unackedMarkers,
  type LedgerEntry,
} from './ledger.js';
import {
  exchange,
  keycloakPassword,
  LoadGenerator,
  type HealthSample,
  type KeycloakTokens,
  type WriteKind,
} from './load.js';
import type { OutboxProbe } from './outbox.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DrillEnv {
  s: StackState;
  tenantId: string;
  tokens: KeycloakTokens;
  kinds: WriteKind[];
  outbox: OutboxProbe;
  recorder: ResultsRecorder;
  runId: string;
  /** Recovery budget after heal (ready + one write per gateway). */
  recoveryBudgetMs: number;
  log(line: string): void;
}

export interface DrillReport {
  id: string;
  title: string;
  faultMs: number;
  /** heal -> every gateway ready and a write accepted on each (null: not within the budget). */
  recoveryMs: number | null;
  writes: string;
  duringFault: string;
  lostAcked: number;
  duplicates: number;
  committedUnacked: number;
  replayed: number;
  replayStatuses: string;
  outbox?: string;
  login?: string;
  workers?: Record<string, number | null>;
  /** Host services whose process exited during the drill. */
  crashed?: string[];
  /** One failed request per (kind, status) with its body (evidence). */
  samples?: LedgerEntry[];
  healthSamples?: HealthSample[];
  notes: string[];
  error?: string;
}

const WORKER_URL: Record<string, (s: StackState) => string> = {
  'etl-worker': (s) => `http://127.0.0.1:${s.ports.etlWorker}/health/ready`,
  'exam-document-worker': (s) => `http://127.0.0.1:${s.ports.examDocumentWorker}/health/ready`,
};

async function httpOk(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    await r.text();
    return r.ok;
  } catch {
    return false;
  }
}

async function waitUntil(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  everyMs = 1_000,
): Promise<number | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return Date.now() - started;
    await sleep(everyMs);
  }
  return null;
}

/** Rows per marker for every write kind (bootstrap role: RLS-free read for verification only). */
async function rowsByMarker(env: DrillEnv, runId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const c = new pg.Client({ connectionString: stackDbUrls(env.s).bootstrap });
  await c.connect();
  try {
    const seen = new Set<string>();
    for (const k of env.kinds) {
      const key = `${k.table}.${k.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const r = await c.query<{ m: string; n: string }>(
        `SELECT ${k.column} AS m, count(*)::text AS n FROM ${k.table} WHERE tenant_id = $1 AND ${k.column} LIKE $2 GROUP BY 1`,
        [env.tenantId, `aitest-t08-${runId}-%`],
      );
      for (const row of r.rows) out.set(row.m, (out.get(row.m) ?? 0) + Number(row.n));
    }
  } finally {
    await c.end();
  }
  return out;
}

/** Every gateway ready and one marked write accepted on each. */
async function serviceRecovered(env: DrillEnv, load: LoadGenerator): Promise<boolean> {
  for (let g = 0; g < env.s.urls.gateways.length; g++) {
    if (!(await httpOk(`${env.s.urls.gateways[g] ?? ''}/health/ready`))) return false;
  }
  for (let g = 0; g < env.s.urls.gateways.length; g++) {
    const e = await load.write(g, load.marker(), 'recovery');
    if (!isAck(e)) return false;
  }
  return true;
}

/** Host services (gateways, workers) of this stack whose process has exited. */
export function deadServices(s: StackState): NodeService[] {
  return (Object.entries(s.services) as Array<[NodeService, { pid: number } | undefined]>)
    .filter(([, rec]) => rec && !isAlive(rec.pid))
    .map(([svc]) => svc);
}

/** Last error-looking line of a service log (crash evidence). */
function lastErrorLine(s: StackState, svc: NodeService): string {
  const file = s.services[svc]?.log;
  if (!file || !existsSync(file)) return '';
  const lines = readFileSync(file, 'utf8').split('\n');
  let i = lines.length - 1;
  while (i >= 0 && !/Unhandled 'error' event|^\w*Error: /.test(lines[i] ?? '')) i--;
  if (i < 0) return '';
  return lines
    .slice(i, i + 3)
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

/** Brings the stack back to a known-good state before a drill. */
export async function preflight(env: DrillEnv, timeoutMs = 180_000): Promise<string | null> {
  for (const svc of deadServices(env.s)) {
    env.log(`preflight: ${svc} is not running (left by an earlier drill); restarting it`);
    await startService(env.s, svc);
  }
  for (const svc of ['postgres', 'redis', 'kafka', 'rabbitmq', 'minio', 'keycloak', 'toxiproxy']) {
    try {
      await waitContainerHealthy(env.s, svc, 60_000);
    } catch (err) {
      return String(err);
    }
  }
  const ok = await waitUntil(
    async () => {
      for (const u of env.s.urls.gateways) if (!(await httpOk(`${u}/health/ready`))) return false;
      return true;
    },
    timeoutMs,
    2_000,
  );
  return ok === null ? 'gateways not ready before the drill' : null;
}

async function login(
  env: DrillEnv,
  gateway: number,
): Promise<{ status: number; ok: boolean; why?: string; token?: string }> {
  const { username, password } = keycloakPassword(env.s, 'uat-teacher');
  const api = new ApiClient(env.s.urls.gateways[gateway]!, { timeoutMs: 20_000 });
  let token: string | undefined;
  const x = await exchange(async () => {
    const r = await api.post(
      '/api/v1/auth/password',
      { username, password },
      { headers: { 'x-tenant-id': env.tenantId } },
    );
    const j = r.json as { accessToken?: string; access_token?: string } | undefined;
    token = j?.accessToken ?? j?.access_token;
    return r;
  });
  const g = gracefulResponse(
    {
      status: x.status,
      ...(x.contentType !== undefined ? { contentType: x.contentType } : {}),
      ...(x.bodySnippet !== undefined ? { body: x.bodySnippet } : {}),
    },
    graceOpts(env.s),
  );
  return {
    status: x.status,
    ok: g.ok,
    ...(g.why ? { why: g.why } : {}),
    ...(x.error ? { why: `transport ${x.error}` } : {}),
    ...(token ? { token } : {}),
  };
}

let drillSeq = 0;

/** Idempotency in-flight lock TTL (60 s) plus margin. */
export const IDEMPOTENCY_LOCK_WAIT_MS = 75_000;

const graceOpts = (s: StackState) => ({
  devInternalMessages: (s.options.nodeEnv ?? 'development') === 'development',
});

export async function runDrill(env: DrillEnv, x: DrillSpec): Promise<DrillReport> {
  const rec = env.recorder;
  // Markers are unique per drill: the ledger of one drill never sees another's rows.
  const runId = `${env.runId}d${++drillSeq}`;
  const report: DrillReport = {
    id: x.id,
    title: x.title,
    faultMs: x.durationMs,
    recoveryMs: null,
    writes: '',
    duringFault: '',
    lostAcked: 0,
    duplicates: 0,
    committedUnacked: 0,
    replayed: 0,
    replayStatuses: '',
    notes: [],
  };
  const pre = await preflight(env);
  if (pre) {
    for (const id of drillCaseIds(x))
      rec.record(id, 'skip', { reason: `preflight failed: ${pre}` });
    report.error = pre;
    return report;
  }
  const users = [...new Set(env.kinds.map((k) => k.user))];
  await env.tokens.refreshAll(users);
  const load = new LoadGenerator({
    gatewayUrls: env.s.urls.gateways,
    tokens: env.tokens,
    tenantId: env.tenantId,
    kinds: env.kinds,
    runId,
  });
  const fault = faultFor(env.s, x);
  const live = new Set(
    env.s.urls.gateways.map((_, i) => i).filter((i) => !(x.target === 'gateway2' && i === 1)),
  );
  env.outbox.reset();
  if (x.outbox) await env.outbox.setup();

  let loginDuring: Awaited<ReturnType<typeof login>> | undefined;
  let faultAt = 0;
  let healAt = 0;
  try {
    load.start();
    await sleep(5_000);
    if (x.outbox) await env.outbox.write(5, `${x.id}:pre`);
    env.log(`${x.id}: inject`);
    load.phase = 'fault';
    faultAt = Date.now();
    await fault.inject();
    await sleep(Math.min(5_000, x.durationMs / 3));
    if (x.outbox) {
      const n = await env.outbox.write(5, `${x.id}:fault`);
      if (n === 0)
        report.notes.push(
          'outbox rows during the fault could not be written (Postgres unreachable): pre-fault rows only',
        );
    }
    if (x.login) loginDuring = await login(env, 0);
    const left = x.durationMs - (Date.now() - faultAt);
    if (left > 0) await sleep(left);
  } finally {
    env.log(`${x.id}: heal`);
    // Recovery is timed from the moment the fault is removed (restart,
    // unpause, toxic removed), so it includes the dependency's own start-up.
    healAt = Date.now();
    load.phase = 'recovery';
    try {
      await fault.heal();
    } catch (err) {
      report.error = `heal failed: ${String(err)}`;
    }
    report.notes.push(`heal step took ${((Date.now() - healAt) / 1000).toFixed(1)} s`);
  }
  const waited = await waitUntil(
    () => serviceRecovered(env, load),
    Math.max(0, env.recoveryBudgetMs - (Date.now() - healAt)),
    1_000,
  );
  const recoveredIn = waited === null ? null : Date.now() - healAt;
  report.recoveryMs = recoveredIn;
  await sleep(5_000);
  await load.stop();
  // Rows before any client retry: what the stack itself kept.
  const rowsBeforeReplay = await rowsByMarker(env, runId);

  // Client retry: every write that never got a 2xx is sent again with the same
  // key, to a gateway that is serving (8 at a time, 3 attempts each plus
  // waits on an in-flight idempotency lock).
  const replays: LedgerEntry[] = [];
  const serving: number[] = [];
  for (let g = 0; g < env.s.urls.gateways.length; g++) {
    if (await httpOk(`${env.s.urls.gateways[g] ?? ''}/health/ready`)) serving.push(g);
  }
  const pending = unackedMarkers(load.entries);
  if (serving.length === 0 && pending.length > 0) {
    report.notes.push(
      `no gateway serving after recovery: ${pending.length} unacknowledged writes not replayed`,
    );
  } else {
    let next = 0;
    const worker = async (w: number) => {
      while (next < pending.length) {
        const e = pending[next++]!;
        let last: LedgerEntry | undefined;
        // 409 IDEMPOTENCY_CONFLICT: the key is still locked by an attempt a
        // killed instance never finished; the lock lapses after its TTL
        // (lockTtlSeconds 60, apps/api-gateway/src/plugins/idempotency.ts), so
        // keep retrying for one TTL plus margin.
        const lockDeadline = Date.now() + IDEMPOTENCY_LOCK_WAIT_MS;
        for (let attempt = 0; attempt < 3;) {
          last = await load.write(serving[(w + attempt) % serving.length]!, e.marker, 'replay');
          if (isAck(last)) break;
          if (last.status === 409 && Date.now() < lockDeadline) {
            await sleep(5_000);
            continue;
          }
          if (last.status >= 400 && last.status < 500 && last.status !== 429) break;
          attempt++;
          await sleep(1_000 * attempt);
        }
        if (last) replays.push(last);
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, w) => worker(w)));
  }
  report.replayed = replays.length;
  report.replayStatuses = statusHistogram(replays);

  const rows = await rowsByMarker(env, runId);
  const firstAttempts = load.entries.filter((e) => e.phase !== 'replay');
  const before = ledgerVerdict(firstAttempts, rowsBeforeReplay);
  const after = ledgerVerdict(load.entries, rows);
  const inFault = load.entries.filter((e) => e.phase === 'fault');
  report.writes = statusHistogram(firstAttempts);
  report.duringFault = statusHistogram(inFault);
  report.lostAcked = before.lostAcked.length;
  report.duplicates = after.duplicates.length;
  report.committedUnacked = before.committedUnacked.length;

  // graceful: every answer on a gateway that should stay up, through fault and recovery.
  const g = gracefulSummary(
    load.entries.filter((e) => e.phase === 'fault' || e.phase === 'recovery'),
    live,
    graceOpts(env.s),
  );
  const badSample = g.bad.slice(0, 3).map((b) => b.why);
  const badSnippet = (() => {
    const m = g.bad[0]?.marker;
    const e = m ? load.entries.find((y) => y.marker === m && y.bodySnippet) : undefined;
    return e?.bodySnippet ? ` first body: ${e.bodySnippet.slice(0, 300)}` : '';
  })();
  rec.record(`${x.id}:graceful`, g.bad.length === 0, {
    detail: `${g.checked} answers checked, ${g.hangs} hangs, ${g.bad.length} not graceful${badSample.length ? `: ${badSample.join('; ')}` : ''}${badSnippet}; during fault ${report.duringFault}`,
  });

  const faultSamples = load.health.filter(
    (h) => h.at >= faultAt && h.at < healAt && live.has(h.gateway),
  );
  const liveSamples = faultSamples.filter((h) => h.path === '/health/live');
  const liveBad = liveSamples.filter((h) => h.status !== 200);
  rec.record(`${x.id}:liveness`, liveSamples.length > 0 && liveBad.length === 0, {
    detail: `${liveSamples.length} /health/live samples during the fault, ${liveBad.length} not 200 (${statusHistogram(liveBad)})`,
  });

  const ready = faultSamples.filter((h) => h.path === '/health/ready');
  if (x.readiness === 'down') {
    const perGw = [...live].map((gw) => ({
      gw,
      down: ready.filter((h) => h.gateway === gw && h.status === 503).length,
      n: ready.filter((h) => h.gateway === gw).length,
    }));
    rec.record(
      `${x.id}:readiness`,
      perGw.every((p) => p.down > 0),
      {
        detail: perGw.map((p) => `gateway${p.gw + 1}: ${p.down}/${p.n} samples 503`).join(', '),
      },
    );
  } else if (x.readiness === 'up') {
    const bad = ready.filter((h) => h.status !== 200);
    rec.record(`${x.id}:readiness`, ready.length > 0 && bad.length === 0, {
      detail: `${ready.length} /health/ready samples, ${bad.length} not 200 (${statusHistogram(bad)})`,
    });
  }

  if (x.writesStayUp) {
    const mine = inFault.filter((e) => live.has(e.gateway));
    const failed = mine.filter((e) => !isAck(e));
    rec.record(`${x.id}:availability`, mine.length > 0 && failed.length === 0, {
      detail: `${mine.length} writes on serving gateways during the fault: ${statusHistogram(mine)}`,
    });
  }

  const faultAndRecovery = load.entries.filter(
    (e) => e.phase === 'fault' || e.phase === 'recovery',
  );
  const misAuth = authMisreports(faultAndRecovery);
  rec.record(`${x.id}:auth-not-misreported`, misAuth.length === 0, {
    detail: `${misAuth.length} writes with a valid token answered 401/403 during the fault or recovery${misAuth[0]?.bodySnippet ? `; first body: ${misAuth[0].bodySnippet.slice(0, 240)}` : ''}`,
  });
  const falseFail = falseFailures(firstAttempts, rowsBeforeReplay);
  rec.record(`${x.id}:no-false-failure`, falseFail.length === 0, {
    detail: `${falseFail.length} writes answered 4xx but committed (${statusHistogram(falseFail) || 'none'})${falseFail[0]?.bodySnippet ? `; first body: ${falseFail[0].bodySnippet.slice(0, 200)}` : ''}`,
  });
  report.samples = sampleEntries(load.entries);
  report.healthSamples = load.health.filter((h) => h.status !== 200).slice(0, 6);

  const dead = deadServices(env.s);
  report.crashed = dead;
  rec.record(`${x.id}:no-crash`, dead.length === 0, {
    detail:
      dead.length === 0
        ? 'every gateway and worker process survived the fault'
        : `process exited during the drill: ${dead.map((svc) => `${svc} (${lastErrorLine(env.s, svc) || 'no error line in its log'})`).join('; ')}`,
  });

  rec.record(`${x.id}:recovery`, recoveredIn !== null && !report.error, {
    detail:
      recoveredIn === null
        ? `not recovered within ${env.recoveryBudgetMs / 1000} s after heal${report.error ? ` (${report.error})` : ''}`
        : `ready + write accepted on every gateway ${(recoveredIn / 1000).toFixed(1)} s after heal`,
  });

  rec.record(`${x.id}:no-loss`, before.lostAcked.length === 0, {
    detail: `${before.writes} marked writes, ${before.acked} acknowledged, ${before.lostAcked.length} acknowledged but missing${before.lostAcked.length ? ` (${before.lostAcked.slice(0, 5).join(', ')})` : ''}, ${before.committedUnacked.length} committed without an ack`,
  });

  rec.record(
    `${x.id}:replay-exactly-once`,
    after.duplicates.length === 0 &&
      after.unackedMissing.length === 0 &&
      after.lostAcked.length === 0,
    {
      detail: `${report.replayed} replayed with the same Idempotency-Key (${report.replayStatuses || 'none'}); after replay ${after.unackedMissing.length} still missing, ${after.duplicates.length} stored twice${
        after.duplicates.length
          ? ` (${after.duplicates
              .slice(0, 3)
              .map((d) => `${d.marker}x${d.rows}`)
              .join(', ')})`
          : ''
      }`,
    },
  );

  if (x.outbox) {
    const { verdict: v, waitedMs } = await env.outbox.settle(120_000);
    const ok = v.written > 0 && v.published === v.written && v.notDelivered.length === 0;
    report.outbox = `${v.written} probe rows, ${v.published} published, ${v.failed.length} failed, ${v.stillPending.length} pending after ${(waitedMs / 1000).toFixed(0)} s, ${v.notDelivered.length} not delivered, ${v.duplicateDeliveries} duplicate deliveries`;
    const why = v.failed[0]
      ? `; first failed row: attempts ${v.failed[0].attempts}, last_error ${String(v.failed[0].last_error).slice(0, 160)}`
      : '';
    rec.record(`${x.id}:outbox`, ok, { detail: `${report.outbox}${why}` });
  }

  if (x.login) {
    const during = loginDuring ?? { status: -1, ok: false, why: 'not attempted' };
    report.login = `during outage ${during.status}${during.why ? ` (${during.why})` : ''}`;
    rec.record(`${x.id}:login-graceful`, [502, 503, 504].includes(during.status) && during.ok, {
      detail: `POST /api/v1/auth/password with valid credentials while Keycloak is down -> ${during.status}${during.why ? ` (${during.why})` : ''}; expected 502/503/504 JSON saying sign-in is unavailable`,
    });
    let after = await login(env, 0);
    const waited = await waitUntil(
      async () => {
        after = await login(env, 0);
        return after.status === 200;
      },
      60_000,
      3_000,
    );
    report.login += `; after heal ${after.status}`;
    rec.record(`${x.id}:login-recovery`, waited !== null, {
      detail: `sign-in after Keycloak restart -> ${after.status}${waited !== null ? ` within ${(waited / 1000).toFixed(0)} s` : ''}`,
    });
  }

  if (x.workers.length > 0) report.workers = {};
  for (const w of x.workers) {
    const url = WORKER_URL[w]!(env.s);
    const t = await waitUntil(() => httpOk(url), 120_000, 2_000);
    report.workers![w] = t;
    rec.record(`${x.id}:worker-recovery:${w}`, t !== null, {
      detail:
        t === null
          ? `${w} /health/ready not 200 within 120 s after recovery`
          : `${w} ready ${(t / 1000).toFixed(0)} s after the gateways recovered`,
    });
  }
  return report;
}
