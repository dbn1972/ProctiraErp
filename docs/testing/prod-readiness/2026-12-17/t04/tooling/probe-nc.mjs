#!/usr/bin/env node
// T4 P4: probe that opens a NEW TCP connection for every request (agent: false), so
// kube-proxy picks a backend per request. probe.mjs reuses keep-alive connections,
// which conntrack pins to one backend, so it can miss a dead endpoint.
// Same JSONL shape as probe.mjs (tick, t, check, status, ms, marker) so its summarize /
// computeRpo helpers apply. Usage: node probe-nc.mjs <out.jsonl> <prefix>  (SIGTERM stops)
import http from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const [out, prefix] = process.argv.slice(2);
const base = new URL(process.env.PROBE_BASE_URL);
const token = process.env.PROBE_TOKEN;
let stop = false;
process.on('SIGTERM', () => (stop = true));
const req = (method, path, body, headers) =>
  new Promise((resolve) => {
    const t0 = Date.now();
    const r = http.request(
      {
        host: base.hostname,
        port: base.port,
        method,
        path,
        agent: false,
        timeout: 2000,
        headers: { connection: 'close', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0 }));
      },
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', () => resolve({ status: 0, ms: Date.now() - t0 }));
    if (body) r.write(body);
    r.end();
  });
writeFileSync(out, '');
let tick = 0;
while (!stop) {
  const t = Date.now();
  tick += 1;
  const marker = `${prefix}-${tick}`;
  const body = JSON.stringify({
    title: marker,
    body: 'T4 DR probe (synthetic, new connection).',
    audienceType: 'all',
  });
  const [ready, write] = await Promise.all([
    req('GET', '/health/ready'),
    req('POST', '/api/v1/communication/circulars', body, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'idempotency-key': marker,
      authorization: `Bearer ${token}`,
    }),
  ]);
  appendFileSync(
    out,
    `${JSON.stringify({ tick, t, check: 'ready', ...ready })}\n${JSON.stringify({ tick, t, check: 'write', ...write, marker })}\n`,
  );
  const wait = 250 - (Date.now() - t);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
