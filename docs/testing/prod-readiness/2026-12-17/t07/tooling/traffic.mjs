// T7 traffic generator against the T7 gateway NodePort (127.0.0.1:36309) only.
// Usage: node traffic.mjs <out.jsonl> <seconds> <spec...>
//   spec = METHOD:PATH:RPS[:JSONBODY]   e.g. GET:/api/v1/students:2  POST:/api/v1/auth/refresh:1:{"refreshToken":"t07"}
// Writes one JSON line per second with status-code counts per spec. No credentials are sent.
import { appendFileSync } from 'node:fs';
const [out, secondsArg, ...specs] = process.argv.slice(2);
const BASE = 'http://127.0.0.1:36309';
const seconds = Number(secondsArg);
if (!out || !Number.isFinite(seconds) || specs.length === 0) {
  console.error('usage: traffic.mjs <out> <seconds> <METHOD:PATH:RPS[:BODY]>...');
  process.exit(2);
}
const parsed = specs.map((s) => {
  const [method, path, rps, ...rest] = s.split(':');
  return {
    method,
    path,
    rps: Number(rps),
    body: rest.length ? rest.join(':') : undefined,
    key: `${method} ${path}`,
  };
});
let bucket = {};
const bump = (key, code) => {
  bucket[key] ??= {};
  bucket[key][code] = (bucket[key][code] ?? 0) + 1;
};
const fire = async (p) => {
  try {
    const res = await fetch(BASE + p.path, {
      method: p.method,
      headers: p.body ? { 'content-type': 'application/json' } : {},
      body: p.body,
      signal: AbortSignal.timeout(8000),
    });
    await res.arrayBuffer();
    bump(p.key, String(res.status));
  } catch (err) {
    bump(p.key, `ERR_${err?.cause?.code ?? err?.name ?? 'unknown'}`);
  }
};
const timers = parsed.map((p) =>
  setInterval(() => void fire(p), Math.max(10, Math.round(1000 / p.rps))),
);
const flush = setInterval(() => {
  const now = Date.now();
  appendFileSync(
    out,
    JSON.stringify({ at: new Date(now).toISOString(), ms: now, counts: bucket }) + '\n',
  );
  bucket = {};
}, 1000);
setTimeout(() => {
  timers.forEach(clearInterval);
  setTimeout(() => {
    clearInterval(flush);
    process.exit(0);
  }, 9000);
}, seconds * 1000);
