// Publish N backlog-probe messages to the T7 broker through the RabbitMQ management API
// (127.0.0.1:36603, compose project prt1217-t07). Credentials come from the environment
// (RMQ_USER / RMQ_PASS) and are never printed. Each message is a valid queue envelope whose
// type the report-card worker ignores and acks (no database work when it drains).
// Usage: RMQ_USER=.. RMQ_PASS=.. node publish.mjs <count> <out.json>
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const [countArg, out] = process.argv.slice(2);
const count = Number(countArg);
const tenant = 'ffffffff-ffff-4fff-bfff-00000000d036';
const url = 'http://127.0.0.1:36603/api/exchanges/%2F/proctira.events/publish';
const auth = 'Basic ' + Buffer.from(`${process.env.RMQ_USER}:${process.env.RMQ_PASS}`).toString('base64');
const routingKey = `tenant.${tenant}.report-card.generate`;
let routed = 0;
let failed = 0;
const started = Date.now();
const one = async () => {
  const id = randomUUID();
  const body = {
    properties: { delivery_mode: 2, content_type: 'application/json', message_id: id, priority: 5 },
    routing_key: routingKey,
    payload: JSON.stringify({
      id,
      tenantId: tenant,
      type: 'prt1217.t07.backlog-probe',
      payload: { probe: true },
      timestamp: new Date().toISOString(),
    }),
    payload_encoding: 'string',
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.ok && json.routed) routed += 1;
  else failed += 1;
};
let next = 0;
const worker = async () => {
  while (next < count) {
    next += 1;
    await one().catch(() => {
      failed += 1;
    });
  }
};
await Promise.all(Array.from({ length: 8 }, worker));
const result = { count, routed, failed, routingKey, ms: Date.now() - started, finishedAt: new Date().toISOString() };
writeFileSync(out, JSON.stringify(result) + '\n');
console.log(JSON.stringify(result));
