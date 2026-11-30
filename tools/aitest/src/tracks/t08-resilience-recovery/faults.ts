/**
 * Fault injection for one throwaway stack. Containers are only ever touched
 * through the foundation composeExec, which pins the call to this stack's
 * proctira-aitest-* project and refuses any other; host services through the
 * foundation stopService/startService (process group, PID+start-time owned).
 * Network faults are toxiproxy toxics added inside the project's own
 * toxiproxy container (toxiproxy.compose.yml).
 */
import { composeExec, startService, stopService, type StackState } from '../../foundation/index.js';

import {
  toxicAddArgs,
  toxicRemoveArgs,
  type ComposeTarget,
  type DrillSpec,
  type Toxic,
} from './drills.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function compose(s: StackState, args: string[]): Promise<string> {
  const r = await composeExec(s, args);
  if (r.code !== 0) {
    throw new Error(
      `compose ${args.join(' ')} -> exit ${r.code}: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`,
    );
  }
  return r.stdout;
}

interface PsRow {
  Service?: string;
  State?: string;
  Health?: string;
}

/** compose ps --format json prints one JSON object per line (or one array on old versions). */
export function parsePs(stdout: string): PsRow[] {
  const t = stdout.trim();
  if (!t) return [];
  if (t.startsWith('[')) return JSON.parse(t) as PsRow[];
  return t
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as PsRow);
}

/** State and health of one compose service of this stack. */
export async function containerState(
  s: StackState,
  svc: string,
): Promise<{ state: string; health: string }> {
  const rows = parsePs(await compose(s, ['ps', '-a', '--format', 'json', svc]));
  const row = rows.find((r) => r.Service === svc) ?? rows[0];
  return { state: row?.State ?? 'missing', health: row?.Health ?? '' };
}

/** Waits until the service runs and (when it has a healthcheck) reports healthy. */
export async function waitContainerHealthy(
  s: StackState,
  svc: string,
  timeoutMs = 240_000,
): Promise<number> {
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    const { state, health } = await containerState(s, svc);
    last = `${state}/${health || 'no-healthcheck'}`;
    if (state === 'running' && (health === '' || health === 'healthy')) return Date.now() - started;
    await sleep(1_000);
  }
  throw new Error(`${svc} not healthy after ${timeoutMs} ms (${last})`);
}

export async function toxiproxyCli(s: StackState, args: string[]): Promise<string> {
  return compose(s, ['exec', '-T', 'toxiproxy', '/toxiproxy-cli', ...args]);
}

export interface Fault {
  inject(): Promise<void>;
  heal(): Promise<void>;
}

export function containerFault(
  s: StackState,
  svc: ComposeTarget,
  fault: 'kill' | 'stop' | 'pause',
): Fault {
  return {
    async inject() {
      if (fault === 'kill') await compose(s, ['kill', '-s', 'SIGKILL', svc]);
      else if (fault === 'stop') await compose(s, ['stop', '-t', '20', svc]);
      else await compose(s, ['pause', svc]);
    },
    async heal() {
      if (fault === 'pause') await compose(s, ['unpause', svc]);
      else await compose(s, ['start', svc]);
      await waitContainerHealthy(s, svc);
    },
  };
}

export function toxicFault(s: StackState, proxy: ComposeTarget, toxic: Toxic): Fault {
  return {
    async inject() {
      await toxiproxyCli(s, toxicAddArgs(toxic, proxy));
    },
    async heal() {
      await toxiproxyCli(s, toxicRemoveArgs(proxy));
    },
  };
}

export function gatewayFault(s: StackState, signal: 'SIGKILL' | 'SIGTERM'): Fault {
  return {
    async inject() {
      await stopService(s, 'gateway2', signal);
    },
    async heal() {
      await startService(s, 'gateway2');
    },
  };
}

export function faultFor(s: StackState, x: DrillSpec): Fault {
  if (x.kind === 'process') return gatewayFault(s, x.fault === 'sigkill' ? 'SIGKILL' : 'SIGTERM');
  if (x.target === 'gateway2') throw new Error(`${x.id}: gateway2 only takes process faults`);
  if (x.kind === 'network') return toxicFault(s, x.target, x.fault as Toxic);
  return containerFault(s, x.target, x.fault as 'kill' | 'stop' | 'pause');
}

/** Removes any toxic this harness may have left (a crashed earlier run) from every proxy. */
export async function clearToxics(s: StackState): Promise<void> {
  for (const p of ['postgres', 'redis', 'kafka', 'rabbitmq', 'minio', 'keycloak']) {
    await composeExec(s, ['exec', '-T', 'toxiproxy', '/toxiproxy-cli', ...toxicRemoveArgs(p)]);
  }
}
