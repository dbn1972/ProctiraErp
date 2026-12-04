#!/usr/bin/env node
/**
 * Unit tests for the rehearsal probe arithmetic (downtime, RTO, RPO) on
 * synthetic samples. Run with: node --test tools/scripts/prod-rehearsal/probe.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, computeRpo, computeRto, summarize } from './probe.mjs';

const INTERVAL = 250;
/** One tick of ready/list/write samples at t = tick * INTERVAL. */
function tick(n, { ready = 200, list = 200, write = 201 } = {}, prefix = 'm') {
  const t = 1_000_000 + n * INTERVAL;
  return [
    { tick: n, t, check: 'ready', status: ready },
    { tick: n, t, check: 'list', status: list },
    { tick: n, t, check: 'write', status: write, marker: `${prefix}-${n}` },
  ];
}
const ticks = (from, to, codes) => {
  const out = [];
  for (let n = from; n <= to; n++) out.push(...tick(n, codes));
  return out;
};

test('classify buckets statuses and treats 0 as a network error', () => {
  assert.equal(classify(200), '2xx');
  assert.equal(classify(204), '2xx');
  assert.equal(classify(302), '3xx');
  assert.equal(classify(429), '4xx');
  assert.equal(classify(503), '5xx');
  assert.equal(classify(0), 'error');
  assert.equal(classify(undefined), 'error');
});

test('no failures → zero downtime', () => {
  const s = summarize(ticks(1, 40), { intervalMs: INTERVAL });
  assert.equal(s.ticks, 40);
  assert.equal(s.failedTicks, 0);
  assert.equal(s.downtimeMs, 0);
  assert.equal(s.byCheck.write['2xx'], 40);
});

test('downtime is the longest failed run, start to next passing tick', () => {
  const samples = [
    ...ticks(1, 10),
    ...ticks(11, 13, { ready: 503 }), // 3 failed ticks
    ...ticks(14, 20),
    ...ticks(21, 26, { write: 0 }), // 6 failed ticks (network error)
    ...ticks(27, 30),
    ...ticks(31, 31, { list: 502 }), // 1 failed tick
  ];
  const s = summarize(samples, { intervalMs: INTERVAL });
  assert.equal(s.failedTicks, 10);
  assert.equal(s.longestFailedTicks, 6);
  assert.equal(s.downtimeMs, 1500);
  assert.equal(s.longestFailedTicksByCheck.ready, 3);
  assert.equal(s.longestFailedTicksByCheck.write, 6);
  assert.equal(s.byCheck.ready['5xx'], 3);
  assert.equal(s.byCheck.write.error, 6);
  assert.equal(s.byCheck.list['5xx'], 1);
});

test('RTO: loss → first tick of a stable streak where ready and write are 2xx', () => {
  const lossAtMs = 1_000_000 + 10 * INTERVAL;
  const samples = [
    ...ticks(1, 10),
    ...ticks(11, 50, { ready: 0, write: 0 }), // down
    ...ticks(51, 53), // brief recovery (3 ticks) — not stable
    ...ticks(54, 55, { write: 503 }),
    ...ticks(56, 80), // stable from tick 56
  ];
  const r = computeRto({ lossAtMs, samples, stableTicks: 8 });
  assert.equal(r.recoveredAt, 1_000_000 + 56 * INTERVAL);
  assert.equal(r.rtoMs, 46 * INTERVAL);
});

test('RTO is null when the service never stabilises after the loss', () => {
  const samples = [...ticks(1, 5), ...ticks(6, 30, { ready: 503 })];
  assert.deepEqual(computeRto({ lossAtMs: 1_000_000 + 5 * INTERVAL, samples }), {
    rtoMs: null,
    recoveredAt: null,
  });
});

test('RPO: newest acknowledged write before the loss minus newest restored write', () => {
  // Backup captured writes up to tick 20; writes continued to tick 40; loss at tick 40.
  const samples = [...ticks(1, 40), ...ticks(41, 45, { write: 503 })];
  const lossAtMs = 1_000_000 + 40 * INTERVAL + 1;
  const restoredMarkers = Array.from({ length: 20 }, (_, i) => `m-${i + 1}`);
  const r = computeRpo({ samples, lossAtMs, restoredMarkers });
  assert.equal(r.ackedBeforeLoss, 40);
  assert.equal(r.lost, 20);
  assert.equal(r.newestAckBeforeLoss, 1_000_000 + 40 * INTERVAL);
  assert.equal(r.newestRestored, 1_000_000 + 20 * INTERVAL);
  assert.equal(r.rpoMs, 20 * INTERVAL);
});

test('RPO ignores failed writes and writes after the loss', () => {
  const samples = [...ticks(1, 10), ...ticks(11, 12, { write: 500 }), ...ticks(13, 20)];
  const lossAtMs = 1_000_000 + 12 * INTERVAL + 1;
  const r = computeRpo({ samples, lossAtMs, restoredMarkers: ['m-1', 'm-10'] });
  assert.equal(r.ackedBeforeLoss, 10);
  assert.equal(r.rpoMs, 0);
  assert.equal(r.lost, 8);
});

test('RPO is null when nothing acknowledged survived (or nothing was acknowledged)', () => {
  const samples = ticks(1, 5);
  assert.equal(computeRpo({ samples, lossAtMs: Infinity, restoredMarkers: [] }).rpoMs, null);
  assert.equal(computeRpo({ samples: [], lossAtMs: 0, restoredMarkers: [] }).ackedBeforeLoss, 0);
});

test('downtime uses wall-clock time when failed ticks wait for the request timeout', () => {
  // Ticks 1-3 pass at 250 ms spacing; ticks 4-6 fail and each takes 2 s (timeout);
  // tick 7 passes. Downtime = t(7) - t(4) = 6000 ms, not 3 ticks × 250 ms.
  const at = (n, t, codes) => tick(n, codes).map((s) => ({ ...s, t }));
  const samples = [
    ...at(1, 0, {}),
    ...at(2, 250, {}),
    ...at(3, 500, {}),
    ...at(4, 750, { ready: 0, list: 0, write: 0 }),
    ...at(5, 2750, { ready: 503, list: 0, write: 0 }),
    ...at(6, 4750, { ready: 0, list: 0, write: 0 }),
    ...at(7, 6750, {}),
  ];
  const s = summarize(samples, { intervalMs: INTERVAL });
  assert.equal(s.longestFailedTicks, 3);
  assert.equal(s.downtimeMs, 6000);
});
test('a failed run that never recovers counts to the last tick + interval', () => {
  const at = (n, t, codes) => tick(n, codes).map((s) => ({ ...s, t }));
  const samples = [...at(1, 0, {}), ...at(2, 250, { ready: 0 }), ...at(3, 2250, { ready: 0 })];
  assert.equal(summarize(samples, { intervalMs: INTERVAL }).downtimeMs, 2250);
});
