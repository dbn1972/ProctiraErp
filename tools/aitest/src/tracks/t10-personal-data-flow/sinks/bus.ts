/**
 * Event sinks:
 * - RabbitMQ: a tap queue bound with `#` to every topic exchange of the
 *   stack (through the management API) before the canaries are planted, then
 *   drained and searched;
 * - Kafka: every topic read from the beginning with the broker's own console
 *   consumer inside the stack's kafka container (composeExec), so no client
 *   library is needed;
 * - MinIO: object data under /data searched for the run's tokens (objects
 *   stored by exports, documents and generated artefacts).
 * Results are per channel → fields; message bodies are never written out.
 */
import { composeExec, stackSecrets, type StackContext } from '../../../foundation/index.js';
import { findCanaries, type Canary } from '../canary.js';

export const TAP_QUEUE = 'aitest-t10-tap';

function mgmt(ctx: StackContext): { base: string; auth: string } {
  const s = ctx.state;
  const pass = stackSecrets(s).rabbitPassword;
  return {
    base: `http://127.0.0.1:${s.ports.rabbitmqMgmt}/api`,
    auth: `Basic ${Buffer.from(`proctira:${pass}`).toString('base64')}`,
  };
}

async function mgmtCall(ctx: StackContext, method: string, path: string, body?: unknown) {
  const { base, auth } = mgmt(ctx);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: auth, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, text };
}

/** Declares the tap queue and binds it to every topic exchange; returns the bound exchanges. */
export async function startRabbitTap(ctx: StackContext): Promise<string[]> {
  const q = encodeURIComponent(TAP_QUEUE);
  const put = await mgmtCall(ctx, 'PUT', `/queues/%2F/${q}`, {
    durable: false,
    auto_delete: false,
  });
  if (put.status >= 300) throw new Error(`declare tap queue: HTTP ${put.status}`);
  return bindTopicExchanges(ctx);
}

/** Binds the tap to topic exchanges created since the last call (exchanges appear on first publish). */
export async function bindTopicExchanges(ctx: StackContext): Promise<string[]> {
  const q = encodeURIComponent(TAP_QUEUE);
  const ex = await mgmtCall(ctx, 'GET', '/exchanges/%2F');
  const list = JSON.parse(ex.text) as Array<{ name: string; type: string }>;
  const bound: string[] = [];
  for (const e of list) {
    if (!e.name || e.name.startsWith('amq.') || e.type !== 'topic') continue;
    const b = await mgmtCall(ctx, 'POST', `/bindings/%2F/e/${encodeURIComponent(e.name)}/q/${q}`, {
      routing_key: '#',
    });
    if (b.status < 300) bound.push(e.name);
  }
  return bound;
}

export interface ChannelHits {
  channel: string;
  messages: number;
  fields: string[];
}

/** Drains the tap queue and returns per-routing-key canary hits. */
export async function drainRabbitTap(
  ctx: StackContext,
  canaries: readonly Canary[],
): Promise<{ messages: number; channels: ChannelHits[] }> {
  const q = encodeURIComponent(TAP_QUEUE);
  const byKey = new Map<string, { messages: number; fields: Set<string> }>();
  let total = 0;
  for (let round = 0; round < 50; round++) {
    const r = await mgmtCall(ctx, 'POST', `/queues/%2F/${q}/get`, {
      count: 500,
      ackmode: 'ack_requeue_false',
      encoding: 'auto',
      truncate: 1_000_000,
    });
    if (r.status >= 300) break;
    const msgs = JSON.parse(r.text) as Array<{
      routing_key: string;
      exchange: string;
      payload: string;
      payload_encoding: string;
      properties?: { headers?: unknown };
    }>;
    if (msgs.length === 0) break;
    for (const m of msgs) {
      total++;
      const body =
        m.payload_encoding === 'base64'
          ? Buffer.from(m.payload, 'base64').toString('utf8')
          : m.payload;
      const key = `${m.exchange}:${m.routing_key}`;
      const e = byKey.get(key) ?? { messages: 0, fields: new Set<string>() };
      e.messages++;
      for (const f of findCanaries(
        `${body}\n${JSON.stringify(m.properties?.headers ?? {})}`,
        canaries,
      )) {
        e.fields.add(f);
      }
      byKey.set(key, e);
    }
  }
  await mgmtCall(ctx, 'DELETE', `/queues/%2F/${q}`);
  return {
    messages: total,
    channels: [...byKey.entries()]
      .map(([channel, e]) => ({ channel, messages: e.messages, fields: [...e.fields].sort() }))
      .sort((a, b) => a.channel.localeCompare(b.channel)),
  };
}

/** Reads every Kafka topic from the beginning inside the kafka container. */
export async function scanKafka(
  ctx: StackContext,
  canaries: readonly Canary[],
): Promise<{ topics: string[]; channels: ChannelHits[]; error?: string }> {
  const list = await composeExec(ctx.state, [
    'exec',
    '-T',
    'kafka',
    'kafka-topics',
    '--bootstrap-server',
    'localhost:29092',
    '--list',
  ]);
  if (list.code !== 0) return { topics: [], channels: [], error: list.stderr.slice(0, 300) };
  const topics = list.stdout
    .split('\n')
    .map((t) => t.trim())
    .filter((t) => t && !t.startsWith('__'));
  const channels: ChannelHits[] = [];
  for (const topic of topics) {
    const r = await composeExec(ctx.state, [
      'exec',
      '-T',
      'kafka',
      'kafka-console-consumer',
      '--bootstrap-server',
      'localhost:29092',
      '--topic',
      topic,
      '--from-beginning',
      '--timeout-ms',
      '8000',
      '--property',
      'print.headers=true',
    ]);
    const lines = r.stdout.split('\n').filter(Boolean);
    channels.push({
      channel: topic,
      messages: lines.length,
      fields: findCanaries(r.stdout, canaries),
    });
  }
  return { topics, channels };
}

/** Object store: files under MinIO /data that hold a token of this run. */
export async function scanMinio(
  ctx: StackContext,
  run: string,
  canaries: readonly Canary[],
): Promise<{ objects: number; files: Array<{ path: string; fields: string[] }>; error?: string }> {
  const count = await composeExec(ctx.state, [
    'exec',
    '-T',
    'minio',
    'sh',
    '-c',
    'find /data -type f -not -path "*/.minio.sys/*" | wc -l',
  ]);
  const grep = await composeExec(ctx.state, [
    'exec',
    '-T',
    'minio',
    'sh',
    '-c',
    `grep -rail "AITCANARY-${run}-" /data --exclude-dir=.minio.sys || true`,
  ]);
  if (grep.code !== 0) return { objects: 0, files: [], error: grep.stderr.slice(0, 300) };
  const files: Array<{ path: string; fields: string[] }> = [];
  for (const path of grep.stdout.split('\n').filter(Boolean)) {
    if (!/^[A-Za-z0-9._/@:+-]+$/.test(path)) continue;
    const body = await composeExec(ctx.state, ['exec', '-T', 'minio', 'cat', path]);
    files.push({
      path: path.replace(/^\/data\//, ''),
      fields: findCanaries(body.stdout, canaries),
    });
  }
  return { objects: Number(count.stdout.trim()) || 0, files };
}
