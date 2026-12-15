/**
 * PRC-M626: adapter secrets never reach a bootstrap run record.
 *
 * Before persisting, every secret field of the adapter configs (DB/Redis
 * passwords, S3/SQS keys, credentials inside a queue URL, custom CDN header
 * values) is replaced with REDACTED. When a secret sink is configured (a vault
 * writer), the secret is handed to it and only the reference it returns is
 * stored, under `secretRefs["<step>.<field>"]`. Without a sink the secret stays
 * in process memory for the connectivity checks and is never persisted.
 * install_bootstrap_runs (db/sql/372) refuses rows that still carry a plain value.
 */
import type { BootstrapStep } from './types';

export const REDACTED = '[REDACTED]';

/** Stores one adapter secret outside the run record and returns its reference. */
export interface InstallSecretSink {
  storeSecret(runId: string, path: string, value: string): Promise<string>;
}

/** Plain secret fields per step, as dotted paths inside that step's config. */
const SECRET_FIELDS: Record<BootstrapStep, readonly string[]> = {
  cdn: [],
  database: ['password'],
  storage: ['accessKeyId', 'secretAccessKey'],
  cache: ['password'],
  queue: ['sqs.accessKeyId', 'sqs.secretAccessKey'],
};

/** URL fields whose userinfo password is a secret. */
const URL_FIELDS: Record<BootstrapStep, readonly string[]> = {
  cdn: [],
  database: [],
  storage: [],
  cache: [],
  queue: ['rabbitmq.url'],
};

/** Fields whose every value is a secret (e.g. Authorization headers). */
const SECRET_MAPS: Record<BootstrapStep, readonly string[]> = {
  cdn: ['custom.headers'],
  database: [],
  storage: [],
  cache: [],
  queue: [],
};

function getParent(
  root: Record<string, unknown>,
  path: string,
): [Record<string, unknown>, string] | null {
  const parts = path.split('.');
  let node: unknown = root;
  for (const part of parts.slice(0, -1)) {
    if (!node || typeof node !== 'object') return null;
    node = (node as Record<string, unknown>)[part];
  }
  if (!node || typeof node !== 'object') return null;
  return [node as Record<string, unknown>, parts[parts.length - 1]!];
}

/** amqp://user:pass@host -> { redacted: amqp://user:[REDACTED]@host, secret: pass } */
function splitUrlPassword(value: string): { redacted: string; secret: string } | null {
  try {
    const url = new URL(value);
    if (!url.password) return null;
    const secret = decodeURIComponent(url.password);
    const replaced = value.replace(`:${url.password}@`, `:${REDACTED}@`);
    if (replaced !== value) return { redacted: replaced, secret };
    // The raw text did not contain the normalised password: drop it instead.
    url.password = '';
    return { redacted: url.toString(), secret };
  } catch {
    return null;
  }
}

/**
 * Deep-copies `configs` with every secret replaced by REDACTED. Secrets go to
 * `sink` (when given); the returned `secretRefs` maps "<step>.<field>" to the
 * sink's reference.
 */
export async function redactAdapterConfigs(
  configs: Partial<Record<BootstrapStep, unknown>>,
  runId: string,
  sink?: InstallSecretSink,
): Promise<{
  adapterConfigs: Record<BootstrapStep, unknown>;
  secretRefs: Record<string, string>;
}> {
  const copy = JSON.parse(JSON.stringify(configs)) as Record<string, Record<string, unknown>>;
  const secretRefs: Record<string, string> = {};
  const keep = async (path: string, value: string) => {
    if (sink) secretRefs[path] = await sink.storeSecret(runId, path, value);
  };
  for (const step of Object.keys(copy) as BootstrapStep[]) {
    const config = copy[step];
    if (!config || typeof config !== 'object') continue;
    for (const field of SECRET_FIELDS[step] ?? []) {
      const found = getParent(config, field);
      if (!found) continue;
      const [parent, key] = found;
      const value = parent[key];
      if (typeof value !== 'string' || value === '' || value === REDACTED) continue;
      await keep(`${step}.${field}`, value);
      parent[key] = REDACTED;
    }
    for (const field of URL_FIELDS[step] ?? []) {
      const found = getParent(config, field);
      if (!found) continue;
      const [parent, key] = found;
      const value = parent[key];
      if (typeof value !== 'string') continue;
      const split = splitUrlPassword(value);
      if (!split) continue;
      await keep(`${step}.${field}`, split.secret);
      parent[key] = split.redacted;
    }
    for (const field of SECRET_MAPS[step] ?? []) {
      const found = getParent(config, field);
      if (!found) continue;
      const [parent, key] = found;
      const map = parent[key];
      if (!map || typeof map !== 'object') continue;
      for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
        if (typeof value !== 'string' || value === REDACTED) continue;
        await keep(`${step}.${field}.${name}`, value);
        (map as Record<string, unknown>)[name] = REDACTED;
      }
    }
  }
  return { adapterConfigs: copy as Record<BootstrapStep, unknown>, secretRefs };
}
