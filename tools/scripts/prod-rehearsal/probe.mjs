#!/usr/bin/env node
/**
 * Production rehearsal — continuous probe (Track 5, phases R3-R6).
 *
 * Every --interval ms (default 250) one tick runs three requests against the
 * gateway (default http://127.0.0.1:35600, the kind NodePort):
 *   ready  GET  /health/ready
 *   list   GET  $PROBE_LIST_PATH   (authenticated; default /api/v1/communication/circulars)
 *   write  POST $PROBE_WRITE_PATH  (authenticated; Idempotency-Key = marker,
 *                                   body { title: marker, ... }; default circulars)
 * Each response is one JSON line in --out. Markers are `<prefix>-<n>`; the
 * restore phase reads them back from the database to measure RPO.
 *
 * Auth: PROBE_TOKEN, or PROBE_USERNAME + PROBE_PASSWORD (+ PROBE_TENANT_ID) for
 * POST /api/v1/auth/password, re-login on 401. Secrets come from env only and
 * are never written to the output.
 *
 * Usage:
 *   node probe.mjs --out probe-r3.jsonl [--duration 600] [--interval 250] [--marker-prefix pr-r3]
 *   (without --duration it runs until SIGTERM/SIGINT, then prints the summary)
 *   node probe.mjs --summarize probe-r3.jsonl [--interval 250]
 *
 * Pure helpers (unit-tested in probe.test.mjs): classify, summarize,
 * computeRto, computeRpo.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** HTTP status → class bucket. `0` means a network error / timeout. */
export function classify(status) {
  if (!Number.isInteger(status) || status <= 0) return 'error';
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  return '5xx';
}

const isOk = (s) => classify(s.status) === '2xx';

/** Group samples into ticks (same `tick` number). */
function byTick(samples) {
  const ticks = new Map();
  for (const s of samples) {
    if (!ticks.has(s.tick)) ticks.set(s.tick, []);
    ticks.get(s.tick).push(s);
  }
  return [...ticks.entries()].sort((a, b) => a[0] - b[0]).map(([tick, list]) => ({ tick, list }));
}

/**
 * Downtime and error totals.
 * A tick fails when any of its checks is not 2xx. Downtime = the longest
 * wall-clock span of a run of consecutive failed ticks: from the first failed
 * tick's start to the next passing tick's start (or the last tick's start +
 * interval when the run never ends). Failed requests can wait for the request
 * timeout, so a tick may take much longer than the interval (rehearsal R5:
 * 43 failed ticks spanned 54 s), and ticks × interval would understate it.
 * longestFailedTicks and per-check longest runs count ticks.
 * @param {{tick:number, check:string, status:number, t:number}[]} samples
 * @param {{ intervalMs?: number }} [opts]
 */
export function summarize(samples, { intervalMs = 250 } = {}) {
  const ticks = byTick(samples);
  const byCheck = {};
  const longestByCheck = {};
  const runByCheck = {};
  let longest = 0;
  let run = 0;
  let failedTicks = 0;
  let runStartT = null;
  let downtimeMs = 0;
  const tickT = (list) => Math.min(...list.map((s) => s.t));
  for (const { list } of ticks) {
    const tickOk = list.every(isOk);
    if (tickOk) {
      if (runStartT !== null) downtimeMs = Math.max(downtimeMs, tickT(list) - runStartT);
      runStartT = null;
      run = 0;
    } else {
      if (runStartT === null) runStartT = tickT(list);
      run += 1;
      failedTicks += 1;
      longest = Math.max(longest, run);
    }
    for (const s of list) {
      const c = (byCheck[s.check] ??= {
        total: 0,
        '2xx': 0,
        '3xx': 0,
        '4xx': 0,
        '5xx': 0,
        error: 0,
      });
      c.total += 1;
      c[classify(s.status)] += 1;
      if (isOk(s)) runByCheck[s.check] = 0;
      else {
        runByCheck[s.check] = (runByCheck[s.check] ?? 0) + 1;
        longestByCheck[s.check] = Math.max(longestByCheck[s.check] ?? 0, runByCheck[s.check]);
      }
    }
  }
  if (runStartT !== null) {
    downtimeMs = Math.max(downtimeMs, tickT(ticks[ticks.length - 1].list) + intervalMs - runStartT);
  }
  return {
    ticks: ticks.length,
    failedTicks,
    longestFailedTicks: longest,
    downtimeMs,
    longestFailedTicksByCheck: longestByCheck,
    byCheck,
    firstT: samples.length ? Math.min(...samples.map((s) => s.t)) : null,
    lastT: samples.length ? Math.max(...samples.map((s) => s.t)) : null,
  };
}

/**
 * RTO: from the loss (ms epoch) to the first tick of the first streak of
 * `stableTicks` consecutive ticks where `ready` and `write` are both 2xx. The
 * streak requirement covers both gateway pods behind the NodePort.
 * @returns {{ rtoMs: number|null, recoveredAt: number|null }}
 */
export function computeRto({ lossAtMs, samples, stableTicks = 8 }) {
  const ticks = byTick(samples.filter((s) => s.t >= lossAtMs));
  let streakStart = null;
  let streak = 0;
  for (const { list } of ticks) {
    const ready = list.find((s) => s.check === 'ready');
    const write = list.find((s) => s.check === 'write');
    if (ready && write && isOk(ready) && isOk(write)) {
      if (streak === 0) streakStart = Math.min(...list.map((s) => s.t));
      streak += 1;
      if (streak >= stableTicks) return { rtoMs: streakStart - lossAtMs, recoveredAt: streakStart };
    } else {
      streak = 0;
      streakStart = null;
    }
  }
  return { rtoMs: null, recoveredAt: null };
}

/**
 * RPO = newest write acknowledged before the loss minus the newest acknowledged
 * write the restored database still holds (ms). `restoredMarkers` is the set of
 * markers read back from the restored database.
 * @param {{ samples: {check:string,status:number,t:number,marker?:string}[], lossAtMs:number, restoredMarkers: Iterable<string> }} input
 */
export function computeRpo({ samples, lossAtMs, restoredMarkers }) {
  const restored = new Set(restoredMarkers);
  const acked = samples.filter((s) => s.check === 'write' && isOk(s) && s.marker && s.t < lossAtMs);
  if (acked.length === 0) {
    return {
      rpoMs: null,
      newestAckBeforeLoss: null,
      newestRestored: null,
      ackedBeforeLoss: 0,
      lost: 0,
    };
  }
  const newestAck = Math.max(...acked.map((s) => s.t));
  const kept = acked.filter((s) => restored.has(s.marker));
  const newestRestored = kept.length ? Math.max(...kept.map((s) => s.t)) : null;
  return {
    rpoMs: newestRestored === null ? null : newestAck - newestRestored,
    newestAckBeforeLoss: newestAck,
    newestRestored,
    ackedBeforeLoss: acked.length,
    lost: acked.length - kept.length,
  };
}

function parseArgs(argv) {
  const a = { interval: 250, duration: 0, out: '', prefix: `pr-${Date.now()}`, summarize: '' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--out') a.out = argv[++i];
    else if (k === '--interval') a.interval = Number(argv[++i]);
    else if (k === '--duration') a.duration = Number(argv[++i]);
    else if (k === '--marker-prefix') a.prefix = argv[++i];
    else if (k === '--summarize') a.summarize = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  if (!Number.isInteger(a.interval) || a.interval < 50)
    throw new Error('--interval must be >= 50 ms');
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(a.prefix)) throw new Error('invalid --marker-prefix');
  return a;
}

export function readSamples(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function request(url, init, timeoutMs) {
  const started = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    return { status: res.status, ms: Date.now() - started };
  } catch {
    return { status: 0, ms: Date.now() - started };
  }
}

async function run(args) {
  const base = (process.env.PROBE_BASE_URL || 'http://127.0.0.1:35600').replace(/\/+$/, '');
  const listPath = process.env.PROBE_LIST_PATH || '/api/v1/communication/circulars';
  const writePath = process.env.PROBE_WRITE_PATH || '/api/v1/communication/circulars';
  const tenant = process.env.PROBE_TENANT_ID || '';
  const timeoutMs = Number(process.env.PROBE_TIMEOUT_MS || 2000);
  let token = process.env.PROBE_TOKEN || '';
  const login = async () => {
    if (!process.env.PROBE_USERNAME) return;
    try {
      const res = await fetch(`${base}/api/v1/auth/password`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(tenant ? { 'x-tenant-id': tenant } : {}),
        },
        body: JSON.stringify({
          username: process.env.PROBE_USERNAME,
          password: process.env.PROBE_PASSWORD,
        }),
        signal: AbortSignal.timeout(5000),
      });
      const j = await res.json().catch(() => ({}));
      token = j.accessToken || j.access_token || token;
    } catch {
      /* gateway down: keep probing, retry on the next 401 */
    }
  };
  if (!token) await login();
  writeFileSync(args.out, '');
  let tick = 0;
  let stop = false;
  const end = args.duration > 0 ? Date.now() + args.duration * 1000 : Infinity;
  process.on('SIGTERM', () => (stop = true));
  process.on('SIGINT', () => (stop = true));
  while (!stop && Date.now() < end) {
    const t = Date.now();
    tick += 1;
    const marker = `${args.prefix}-${tick}`;
    const auth = token ? { authorization: `Bearer ${token}` } : {};
    const tenantH = tenant ? { 'x-tenant-id': tenant } : {};
    const [ready, list, write] = await Promise.all([
      request(`${base}/health/ready`, {}, timeoutMs),
      request(`${base}${listPath}?limit=1`, { headers: { ...auth, ...tenantH } }, timeoutMs),
      request(
        `${base}${writePath}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': marker,
            ...auth,
            ...tenantH,
          },
          body: JSON.stringify({
            title: marker,
            body: 'Production rehearsal probe (synthetic).',
            audienceType: 'all',
          }),
        },
        timeoutMs,
      ),
    ]);
    const lines = [
      { tick, t, check: 'ready', status: ready.status, ms: ready.ms },
      { tick, t, check: 'list', status: list.status, ms: list.ms },
      { tick, t, check: 'write', status: write.status, ms: write.ms, marker },
    ];
    appendFileSync(args.out, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    if ((list.status === 401 || write.status === 401) && process.env.PROBE_USERNAME) await login();
    const wait = args.interval - (Date.now() - t);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  console.log(
    JSON.stringify(summarize(readSamples(args.out), { intervalMs: args.interval }), null, 2),
  );
}

// Under `node -e` (run.sh imports the helpers that way) argv[1] is the first
// script argument, which is this file's path: that is not a direct run.
const isEval = process.execArgv.some((a) => ['-e', '--eval', '-p', '--print'].includes(a));
const isDirect =
  !isEval && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`probe: ${err.message}`);
    process.exit(2);
  }
  if (args.summarize) {
    console.log(
      JSON.stringify(
        summarize(readSamples(args.summarize), { intervalMs: args.interval }),
        null,
        2,
      ),
    );
  } else if (!args.out) {
    console.error('probe: --out <file.jsonl> is required');
    process.exit(2);
  } else {
    run(args).catch((err) => {
      console.error(`probe: ${err.message}`);
      process.exit(1);
    });
  }
}
