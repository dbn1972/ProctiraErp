/**
 * The drill catalogue (pure): one entry per (target x fault), case ids
 * `chaos:<target>:<fault>` and `net:<target>:<toxic>`, with what the drill
 * expects of the stack while the fault is on.
 *
 * Expectations come from the code under test:
 * - apps/api-gateway/src/plugins/health.ts: /health/live is process-only;
 *   /health/ready probes Postgres and Redis (configured) only, so it must go
 *   503 when either is gone and stay 200 for Kafka, RabbitMQ, MinIO, Keycloak.
 * - QUEUE_BACKEND=rabbitmq (full profile): the gateway's transactional outbox
 *   relays to RabbitMQ; Kafka is not on the gateway's request path.
 * - Keycloak mode: access tokens are verified against cached JWKS, so tokens
 *   issued before a Keycloak outage keep working; /api/v1/auth/password needs
 *   Keycloak and must fail as "temporarily unavailable", not as bad credentials.
 * - A killed gateway instance takes only its own requests with it.
 */

export type ComposeTarget = 'postgres' | 'redis' | 'kafka' | 'rabbitmq' | 'keycloak' | 'minio';
export type Target = ComposeTarget | 'gateway2';
export type ContainerFault = 'kill' | 'stop' | 'pause';
export type ProcessFault = 'sigkill' | 'sigterm';
export type Toxic = 'latency' | 'reset_peer' | 'timeout' | 'bandwidth';

export interface DrillSpec {
  id: string;
  title: string;
  target: Target;
  fault: ContainerFault | ProcessFault | Toxic;
  kind: 'container' | 'process' | 'network';
  /** How long the fault stays on. */
  durationMs: number;
  /** Gateway /health/ready while the fault is on: 'down' must be seen, 'up' must hold, 'any' is not asserted. */
  readiness: 'down' | 'up' | 'any';
  /** Writes on the gateways that stay up must keep succeeding (dependency not on the write path). */
  writesStayUp: boolean;
  /** Inject outbox probe rows before and during the fault and require their delivery after heal. */
  outbox: boolean;
  /** Keycloak login path checks. */
  login: boolean;
  /** Workers whose readiness must come back after heal. */
  workers: Array<'etl-worker' | 'exam-document-worker'>;
}

const S = 1000;

function d(x: Omit<DrillSpec, 'id'> & { id?: string }): DrillSpec {
  const prefix = x.kind === 'network' ? 'net' : 'chaos';
  return { ...x, id: x.id ?? `${prefix}:${x.target}:${x.fault}` };
}

export const DRILLS: readonly DrillSpec[] = [
  d({
    title: 'gateway instance 2 killed (SIGKILL) under load, gateway 1 keeps serving',
    target: 'gateway2',
    fault: 'sigkill',
    kind: 'process',
    durationMs: 30 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'gateway instance 2 stopped gracefully (SIGTERM) under load',
    target: 'gateway2',
    fault: 'sigterm',
    kind: 'process',
    durationMs: 30 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'Postgres killed (SIGKILL), then started again',
    target: 'postgres',
    fault: 'kill',
    kind: 'container',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: true,
    login: false,
    workers: ['etl-worker', 'exam-document-worker'],
  }),
  d({
    title: 'Postgres stopped cleanly (SIGTERM, fast shutdown), then started again',
    target: 'postgres',
    fault: 'stop',
    kind: 'container',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: ['etl-worker'],
  }),
  d({
    title: 'Postgres frozen (docker pause): connections stay open but nothing answers',
    target: 'postgres',
    fault: 'pause',
    kind: 'container',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'Redis killed, then started again (AOF volume kept)',
    target: 'redis',
    fault: 'kill',
    kind: 'container',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'RabbitMQ killed for 60 s: outbox keeps events and relays them after the broker returns',
    target: 'rabbitmq',
    fault: 'kill',
    kind: 'container',
    durationMs: 60 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: true,
    login: false,
    workers: ['exam-document-worker'],
  }),
  d({
    title: 'Kafka killed: not on the gateway request path (QUEUE_BACKEND=rabbitmq)',
    target: 'kafka',
    fault: 'kill',
    kind: 'container',
    durationMs: 30 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'Keycloak killed: issued tokens keep working, password sign-in fails as unavailable',
    target: 'keycloak',
    fault: 'kill',
    kind: 'container',
    durationMs: 45 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: false,
    login: true,
    workers: [],
  }),
  d({
    title: 'Postgres link latency 2 s (+/-200 ms jitter) for 30 s',
    target: 'postgres',
    fault: 'latency',
    kind: 'network',
    durationMs: 30 * S,
    readiness: 'any',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'Postgres link resets every connection (reset_peer) for 30 s',
    target: 'postgres',
    fault: 'reset_peer',
    kind: 'network',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'Redis link black-holed (timeout toxic: data stops, sockets stay open) for 30 s',
    target: 'redis',
    fault: 'timeout',
    kind: 'network',
    durationMs: 30 * S,
    readiness: 'down',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
  d({
    title: 'RabbitMQ link black-holed (timeout toxic) for 30 s',
    target: 'rabbitmq',
    fault: 'timeout',
    kind: 'network',
    durationMs: 30 * S,
    readiness: 'up',
    writesStayUp: true,
    outbox: true,
    login: false,
    workers: [],
  }),
  d({
    title: 'Postgres link throttled to 8 KB/s for 30 s',
    target: 'postgres',
    fault: 'bandwidth',
    kind: 'network',
    durationMs: 30 * S,
    readiness: 'any',
    writesStayUp: false,
    outbox: false,
    login: false,
    workers: [],
  }),
];

/** Selects drills by comma-separated id or substring list (AITEST_T08_DRILLS); empty = all. */
export function selectDrills(
  filter: string | undefined,
  all: readonly DrillSpec[] = DRILLS,
): DrillSpec[] {
  const parts = (filter ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length === 0) return [...all];
  if (parts.includes('none')) return [];
  return all.filter((x) => parts.some((p) => x.id === p || x.id.includes(p)));
}

export const TOXIC_NAME = 'aitest-t08';

/** toxiproxy-cli arguments that add the drill's toxic to its proxy. */
export function toxicAddArgs(t: Toxic, proxy: string): string[] {
  const attrs: Record<Toxic, string[]> = {
    latency: ['-t', 'latency', '-a', 'latency=2000', '-a', 'jitter=200'],
    reset_peer: ['-t', 'reset_peer', '-a', 'timeout=0'],
    // timeout=0: data is dropped and the connection is never closed (a black hole).
    timeout: ['-t', 'timeout', '-a', 'timeout=0'],
    bandwidth: ['-t', 'bandwidth', '-a', 'rate=8'],
  };
  return ['toxic', 'add', ...attrs[t], '-n', TOXIC_NAME, proxy];
}

export function toxicRemoveArgs(proxy: string): string[] {
  return ['toxic', 'remove', '-n', TOXIC_NAME, proxy];
}

/** Case ids one drill records (stable, for pending-fixes.json). */
export function drillCaseIds(x: DrillSpec): string[] {
  const ids = [`${x.id}:graceful`, `${x.id}:liveness`];
  if (x.readiness !== 'any') ids.push(`${x.id}:readiness`);
  if (x.writesStayUp) ids.push(`${x.id}:availability`);
  ids.push(
    `${x.id}:auth-not-misreported`,
    `${x.id}:no-false-failure`,
    `${x.id}:no-crash`,
    `${x.id}:recovery`,
    `${x.id}:no-loss`,
    `${x.id}:replay-exactly-once`,
  );
  if (x.outbox) ids.push(`${x.id}:outbox`);
  if (x.login) ids.push(`${x.id}:login-graceful`, `${x.id}:login-recovery`);
  for (const w of x.workers) ids.push(`${x.id}:worker-recovery:${w}`);
  return ids;
}
