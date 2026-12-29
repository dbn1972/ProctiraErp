#!/usr/bin/env node
/**
 * Local compose contract (docker-compose.yml).
 *
 *   PRC-L335: every service with a `build:` (first-party app image) declares a
 *             compose-level `healthcheck`, so dependents can use
 *             `condition: service_healthy` and `docker compose ps` shows health.
 *   PRC-L460: the postgres container superuser (POSTGRES_USER) does not default
 *             to the migrator/runtime role, MIGRATOR_PASSWORD/APP_ROLE_PASSWORD
 *             are required from .env, and db/docker-init/* hard-codes no
 *             `PASSWORD '<literal>'`.
 *   UAT-ENV-008 (PRC-M311 step): the MinIO image is pinned by `@sha256:` digest
 *             and not taken from a repository that cannot be pulled anonymously.
 *   UAT-ENV-009: every published port binds to a loopback host IP
 *             (`${BIND_ADDRESS:-127.0.0.1}:...` or `host_ip:`), never all interfaces.
 *   PRC-M311 / PRC-M530 (infrastructure/docker/docker-compose.production.yml,
 *             the single-node production overlay):
 *             - ALLOW_SANDBOX_PROVIDERS is '0' on api-gateway
 *             - Keycloak runs `start` (production mode) with KEYCLOAK_ADMIN and
 *               KEYCLOAK_ADMIN_PASSWORD required via ${VAR:?}
 *             - Kafka KAFKA_AUTO_CREATE_TOPICS_ENABLE is 'false' and a
 *               kafka-topics-init service exists
 *             - every base service that publishes ports is re-declared with
 *               `!reset` / `!override` (compose otherwise merges the base
 *               ${BIND_ADDRESS:-...} entries back in), and every remaining port
 *               binds the literal 127.0.0.1
 *             - the gateway's secrets are required via ${VAR:?}
 *             - no image uses :latest or omits a tag/digest
 *             - PRT-T04-1: Postgres archives WAL (wal_level replica/logical,
 *               archive_mode on, archive_timeout <= 300 s, an archive_command
 *               into /wal-archive that never overwrites and renames a .part
 *               copy), and a wal-shipper service runs pg-wal-ship.sh on the
 *               same volume with PITR_OFFSITE_URI and BACKUP_AGE_RECIPIENT
 *               required and no age identity
 *   PRT-T04-2: the postgres healthcheck probes TCP (pg_isready -h), not the
 *             Unix socket the image's init-only server also answers on.
 *
 * Usage: node tools/scripts/check-compose-contract.mjs [--root <dir>]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseDocument } from 'yaml';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** PRC-L335: built services without a healthcheck. Returns error strings. */
export function checkBuiltServiceHealthchecks(compose) {
  const errors = [];
  for (const [name, svc] of Object.entries(compose?.services ?? {})) {
    if (svc && svc.build !== undefined) {
      const hc = svc.healthcheck;
      if (!hc || hc.disable === true || !hc.test) {
        errors.push(`docker-compose.yml service ${name} has build: but no healthcheck (PRC-L335)`);
      }
    }
  }
  return errors;
}

const RESERVED_ROLES = new Set(['proctira', 'proctira_app']);

/** Resolves the default of a compose value such as `${VAR:-default}` or a literal. */
export function composeDefault(value) {
  const s = String(value ?? '');
  const m = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-([^}]*))?\}$/.exec(s);
  if (m) return m[1] ?? '';
  return s;
}

/**
 * PRC-L460: the postgres container superuser must not default to the migrator
 * or runtime role, and the role passwords must come from .env.
 */
export function checkPostgresBootstrap(compose) {
  const errors = [];
  const env = compose?.services?.postgres?.environment ?? {};
  const user = composeDefault(env.POSTGRES_USER);
  if (!user || RESERVED_ROLES.has(user)) {
    errors.push(
      `docker-compose.yml postgres POSTGRES_USER defaults to '${user}'; it must be a separate bootstrap superuser, not the migrator/runtime role (PRC-L460)`,
    );
  }
  for (const key of ['MIGRATOR_PASSWORD', 'APP_ROLE_PASSWORD']) {
    if (!/^\$\{[A-Z_]+:\?/.test(String(env[key] ?? ''))) {
      errors.push(
        `docker-compose.yml postgres ${key} must be required from .env (\${${key}:?...}) (PRC-L460)`,
      );
    }
  }
  return errors;
}

/**
 * PRT-T04-2: on a fresh volume the postgres image runs a temporary server with
 * listen_addresses='' for docker-entrypoint-initdb.d. A Unix-socket pg_isready
 * reports that server healthy while TCP clients are refused, so the healthcheck
 * must probe TCP (`pg_isready -h <loopback>`).
 */
export function checkPostgresHealthcheckTcp(compose) {
  const hc = compose?.services?.postgres?.healthcheck;
  if (!hc) return [];
  const test = Array.isArray(hc.test) ? hc.test.join(' ') : String(hc.test ?? '');
  if (/\bpg_isready\b/.test(test) && /\s-h\s+(127\.0\.0\.1|localhost)\b/.test(test)) return [];
  return [
    `docker-compose.yml postgres healthcheck must probe TCP (pg_isready -h 127.0.0.1 ...); the Unix socket also answers while the init-only server refuses TCP (PRT-T04-2)`,
  ];
}

/** PRC-L460: no hard-coded role passwords in db/docker-init. `files` maps name -> text. */
export function checkDockerInitPasswords(files) {
  const errors = [];
  for (const [name, text] of Object.entries(files)) {
    String(text)
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (/PASSWORD\s+'[^']*'/i.test(line)) {
          errors.push(`db/docker-init/${name}:${i + 1} hard-codes a role password (PRC-L460)`);
        }
      });
  }
  return errors;
}

/**
 * Splits a short-syntax port spec on `:` outside `${...}` and `[...]`, so
 * `${BIND_ADDRESS:-127.0.0.1}:${WEB_PORT:-3001}:3001` gives three parts.
 */
export function splitPortSpec(spec) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const ch of String(spec)) {
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
    if (ch === ':' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}
/** True when a host IP (literal or `${VAR:-default}`) resolves to a loopback address. */
export function isLoopbackHostIp(value) {
  const ip = composeDefault(value).replace(/^\[(.*)\]$/, '$1');
  return /^127(\.\d{1,3}){3}$/.test(ip) || ip === '::1';
}
/**
 * UAT-ENV-009: every published port names a loopback host IP, normally
 * `${BIND_ADDRESS:-127.0.0.1}`. A port without one listens on every interface.
 * Handles the short syntax (`'ip:host:container'`) and the long syntax (`host_ip:`).
 */
export function checkPublishedPortBindAddress(compose) {
  const errors = [];
  for (const [name, svc] of Object.entries(compose?.services ?? {})) {
    for (const port of svc?.ports ?? []) {
      let hostIp;
      if (port !== null && typeof port === 'object') {
        hostIp = port.host_ip;
      } else {
        const parts = splitPortSpec(port);
        hostIp = parts.length === 3 ? parts[0] : undefined;
      }
      if (hostIp === undefined || !isLoopbackHostIp(hostIp)) {
        const shown = typeof port === 'object' ? JSON.stringify(port) : String(port);
        errors.push(
          `docker-compose.yml service ${name} publishes port ${shown} without a loopback bind address; use '\${BIND_ADDRESS:-127.0.0.1}:<host>:<container>' (UAT-ENV-009)`,
        );
      }
    }
  }
  return errors;
}

/**
 * MinIO repositories that cannot be pulled anonymously (UAT-ENV-008): Docker Hub
 * `minio/minio` was withdrawn and `quay.io/minio/minio` requires authentication.
 */
const UNPULLABLE_MINIO_REPOS = new Set([
  'minio/minio',
  'docker.io/minio/minio',
  'index.docker.io/minio/minio',
  'quay.io/minio/minio',
]);

/** Splits an image reference into its repository (no tag, no digest) and digest. */
export function parseImageRef(image) {
  const s = String(image ?? '').trim();
  const at = s.indexOf('@');
  const name = at >= 0 ? s.slice(0, at) : s;
  const digest = at >= 0 ? s.slice(at + 1) : '';
  const lastSlash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  const repository = colon > lastSlash ? name.slice(0, colon) : name;
  return { repository, digest };
}

/**
 * UAT-ENV-008 / PRC-M311: every MinIO service image (service `minio` or an image
 * whose repository ends in `/minio`) is pinned by `@sha256:` digest and does not
 * come from a repository that cannot be pulled anonymously.
 */
export function checkMinioImagePin(compose) {
  const errors = [];
  for (const [name, svc] of Object.entries(compose?.services ?? {})) {
    const image = svc?.image;
    if (image === undefined) continue;
    const { repository, digest } = parseImageRef(image);
    if (name !== 'minio' && !/(^|\/)minio$/.test(repository)) continue;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
      errors.push(
        `docker-compose.yml service ${name} image '${image}' is not pinned by @sha256: digest (UAT-ENV-008, PRC-M311)`,
      );
    }
    if (UNPULLABLE_MINIO_REPOS.has(repository)) {
      errors.push(
        `docker-compose.yml service ${name} image '${image}' uses ${repository}, which cannot be pulled anonymously (UAT-ENV-008, PRC-M311)`,
      );
    }
  }
  return errors;
}

export const PRODUCTION_OVERLAY_REL = 'infrastructure/docker/docker-compose.production.yml';
/** Gateway variables that must be required (`${VAR:?...}`) in the production overlay. */
export const PRODUCTION_REQUIRED_GATEWAY_VARS = [
  'DATABASE_URL',
  'REDIS_URL',
  'RABBITMQ_URL',
  'JWT_SECRET',
  'COOKIE_SECRET',
  'CORS_ORIGINS',
  'TRUSTED_PROXY_CIDRS',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'KEYCLOAK_CLIENT_SECRET',
];
const isRequiredVar = (value) => /^\$\{[A-Za-z_][A-Za-z0-9_]*:\?/.test(String(value ?? ''));

/**
 * Parses the production overlay keeping the compose merge tags
 * (`!reset` / `!override`) that plain `parse` drops.
 * @param {string} text
 * @returns {{ compose: any, portTags: Record<string, string|undefined> }}
 */
export function parseProductionOverlay(text) {
  const doc = parseDocument(text, {
    customTags: [
      { tag: '!reset', collection: 'seq', resolve: (seq) => seq },
      { tag: '!override', collection: 'seq', resolve: (seq) => seq },
    ],
  });
  if (doc.errors.length > 0) throw new Error(`invalid YAML: ${doc.errors[0].message}`);
  const compose = doc.toJS();
  const portTags = {};
  const volumeTags = {};
  for (const name of Object.keys(compose?.services ?? {})) {
    portTags[name] = doc.getIn(['services', name, 'ports'], true)?.tag;
    volumeTags[name] = doc.getIn(['services', name, 'volumes'], true)?.tag;
  }
  return { compose, portTags, volumeTags };
}

/** Repo realm export: development client secret and the `india-admin` user. */
const DEV_REALM_FILE = 'infra/keycloak/proctira-realm.json';

/**
 * PRC-M311 / PRC-M530: the single-node production overlay posture.
 * @param {{ base: any, overlay: any, portTags: Record<string, string|undefined> }} input
 */
export function checkProductionOverlay({ base, overlay, portTags = {}, volumeTags = {} }) {
  const errors = [];
  const where = PRODUCTION_OVERLAY_REL;
  const svc = (name) => overlay?.services?.[name] ?? {};
  const gw = svc('api-gateway').environment ?? {};
  if (String(gw.ALLOW_SANDBOX_PROVIDERS) !== '0') {
    errors.push(`${where}: api-gateway ALLOW_SANDBOX_PROVIDERS must be '0' (PRC-M530)`);
  }
  const kc = svc('keycloak');
  const kcCommand = Array.isArray(kc.command) ? kc.command : String(kc.command ?? '').split(/\s+/);
  if (kcCommand[0] !== 'start') {
    errors.push(
      `${where}: keycloak must run 'start' (production mode), not '${kcCommand[0] ?? ''}' (PRC-M530)`,
    );
  }
  for (const key of ['KEYCLOAK_ADMIN', 'KEYCLOAK_ADMIN_PASSWORD']) {
    if (!isRequiredVar(kc.environment?.[key])) {
      errors.push(`${where}: keycloak ${key} must be required via \${${key}:?...} (PRC-M530)`);
    }
  }
  // Production Keycloak imports an operator-rendered realm, never the repo
  // export (it ships a development client secret and a user with a committed
  // password). The base mounts that export, so the overlay must !override it.
  const kcVolumes = (kc.volumes ?? []).map((v) =>
    v !== null && typeof v === 'object' ? String(v.source ?? '') : String(v),
  );
  if (volumeTags.keycloak !== '!override') {
    errors.push(
      `${where}: keycloak must re-declare volumes with !override; a plain list merges the base mount of ${DEV_REALM_FILE} back in (PRC-M530)`,
    );
  }
  if (kcVolumes.some((v) => v.includes(DEV_REALM_FILE))) {
    errors.push(`${where}: keycloak must not import ${DEV_REALM_FILE} in production (PRC-M530)`);
  }
  if (
    !kcVolumes.some((v) =>
      /^\$\{KEYCLOAK_REALM_FILE:\?[^}]*\}:\/opt\/keycloak\/data\/import\//.test(v),
    )
  ) {
    errors.push(
      `${where}: keycloak realm import must come from \${KEYCLOAK_REALM_FILE:?...} (operator-rendered realm) (PRC-M530)`,
    );
  }
  if (String(svc('kafka').environment?.KAFKA_AUTO_CREATE_TOPICS_ENABLE) !== 'false') {
    errors.push(`${where}: kafka KAFKA_AUTO_CREATE_TOPICS_ENABLE must be 'false' (PRC-M311)`);
  }
  if (!overlay?.services?.['kafka-topics-init']) {
    errors.push(`${where}: missing kafka-topics-init one-shot service (PRC-M311)`);
  }
  for (const [name, baseSvc] of Object.entries(base?.services ?? {})) {
    if (!Array.isArray(baseSvc?.ports) || baseSvc.ports.length === 0) continue;
    const tag = portTags[name];
    if (tag !== '!reset' && tag !== '!override') {
      errors.push(
        `${where}: service ${name} must re-declare ports with !reset or !override; a plain list merges the base ports back in (PRC-M311)`,
      );
    }
  }
  for (const [name, s] of Object.entries(overlay?.services ?? {})) {
    for (const port of s?.ports ?? []) {
      const hostIp =
        port !== null && typeof port === 'object'
          ? port.host_ip
          : splitPortSpec(port).length === 3
            ? splitPortSpec(port)[0]
            : undefined;
      if (hostIp !== '127.0.0.1' && hostIp !== '::1') {
        errors.push(
          `${where}: service ${name} port ${typeof port === 'object' ? JSON.stringify(port) : port} must bind the literal 127.0.0.1 (PRC-M311)`,
        );
      }
    }
    if (s?.image !== undefined) {
      const image = String(s.image);
      const { digest } = parseImageRef(image);
      const name0 = image.split('@')[0];
      const tag =
        name0.lastIndexOf(':') > name0.lastIndexOf('/')
          ? name0.slice(name0.lastIndexOf(':') + 1)
          : '';
      if (tag === 'latest' || (!tag && !digest)) {
        errors.push(
          `${where}: service ${name} image '${image}' must be pinned (no :latest, tag or digest required)`,
        );
      }
    }
  }
  for (const key of PRODUCTION_REQUIRED_GATEWAY_VARS) {
    if (!isRequiredVar(gw[key])) {
      errors.push(`${where}: api-gateway ${key} must be required via \${${key}:?...} (PRC-M311)`);
    }
  }
  errors.push(...checkProductionPitr(overlay));
  return errors;
}

/** Values of `-c name=value` pairs in a compose `command` list. */
function postgresSettings(command) {
  const args = Array.isArray(command) ? command.map(String) : [];
  const settings = {};
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] !== '-c') continue;
    const eq = args[i + 1].indexOf('=');
    if (eq > 0) settings[args[i + 1].slice(0, eq)] = args[i + 1].slice(eq + 1);
  }
  return settings;
}
const mountsVolume = (svc, spec) =>
  (svc?.volumes ?? []).some((v) =>
    v !== null && typeof v === 'object'
      ? `${v.source}:${v.target}` === spec
      : String(v).replace(/:(ro|rw)$/, '') === spec,
  );

/**
 * PRT-T04-1: point-in-time recovery on the single-node production posture.
 * Postgres archives WAL into the wal-archive volume and wal-shipper moves it,
 * encrypted, offsite (tools/scripts/pg-wal-ship.sh).
 */
export function checkProductionPitr(overlay) {
  const errors = [];
  const where = PRODUCTION_OVERLAY_REL;
  const pg = overlay?.services?.postgres ?? {};
  const set = postgresSettings(pg.command);
  if (!['replica', 'logical'].includes(set.wal_level)) {
    errors.push(`${where}: postgres must run with -c wal_level=replica (PRT-T04-1)`);
  }
  if (!['on', 'always'].includes(set.archive_mode)) {
    errors.push(`${where}: postgres must run with -c archive_mode=on (PRT-T04-1)`);
  }
  const timeout = /^(\d+)s?$/.exec(set.archive_timeout ?? '');
  if (!timeout || Number(timeout[1]) < 1 || Number(timeout[1]) > 300) {
    errors.push(
      `${where}: postgres archive_timeout must be set to at most 300s (the 5-minute PITR RPO) (PRT-T04-1)`,
    );
  }
  const ac = set.archive_command ?? '';
  if (
    !ac.includes('test ! -f /wal-archive/%f') ||
    !ac.includes('/wal-archive/%f.part') ||
    !/\bmv \/wal-archive\/%f\.part \/wal-archive\/%f\b/.test(ac)
  ) {
    errors.push(
      `${where}: postgres archive_command must copy %p to /wal-archive/%f.part, rename it to /wal-archive/%f and never overwrite (test ! -f) (PRT-T04-1)`,
    );
  }
  if (!mountsVolume(pg, 'wal-archive:/wal-archive')) {
    errors.push(`${where}: postgres must mount wal-archive:/wal-archive (PRT-T04-1)`);
  }
  const shipper = overlay?.services?.['wal-shipper'];
  if (!shipper) {
    errors.push(`${where}: missing wal-shipper service (pg-wal-ship.sh) (PRT-T04-1)`);
    return errors;
  }
  const cmd = Array.isArray(shipper.command)
    ? shipper.command.join(' ')
    : String(shipper.command ?? '');
  if (!cmd.includes('tools/scripts/pg-wal-ship.sh')) {
    errors.push(`${where}: wal-shipper must run tools/scripts/pg-wal-ship.sh (PRT-T04-1)`);
  }
  if (!mountsVolume(shipper, 'wal-archive:/wal-archive')) {
    errors.push(`${where}: wal-shipper must mount wal-archive:/wal-archive (PRT-T04-1)`);
  }
  const env = shipper.environment ?? {};
  for (const key of ['PITR_OFFSITE_URI', 'BACKUP_AGE_RECIPIENT']) {
    if (!isRequiredVar(env[key])) {
      errors.push(`${where}: wal-shipper ${key} must be required via \${${key}:?...} (PRT-T04-1)`);
    }
  }
  for (const key of Object.keys(env)) {
    if (/^BACKUP_AGE_IDENTITY/.test(key)) {
      errors.push(
        `${where}: wal-shipper must not receive ${key}; the age identity stays off the database host (PRT-T04-1)`,
      );
    }
  }
  if (!shipper.healthcheck?.test) {
    errors.push(`${where}: wal-shipper must declare a healthcheck (PRT-T04-1)`);
  }
  if (!overlay?.volumes || !Object.hasOwn(overlay.volumes, 'wal-archive')) {
    errors.push(`${where}: missing top-level volume wal-archive (PRT-T04-1)`);
  }
  return errors;
}

/** Runs every contract over the parsed files. */
export function checkComposeContract({ compose, dockerInit = {} }) {
  return [
    ...checkBuiltServiceHealthchecks(compose),
    ...checkPublishedPortBindAddress(compose),
    ...checkPostgresBootstrap(compose),
    ...checkPostgresHealthcheckTcp(compose),
    ...checkDockerInitPasswords(dockerInit),
    ...checkMinioImagePin(compose),
  ];
}

function readDockerInit(root) {
  const dir = join(root, 'db/docker-init');
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
}

function main(argv) {
  const rootIdx = argv.indexOf('--root');
  const root = rootIdx >= 0 ? resolve(argv[rootIdx + 1]) : DEFAULT_ROOT;
  const compose = parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8'));
  const errors = checkComposeContract({ compose, dockerInit: readDockerInit(root) });
  const overlayPath = join(root, PRODUCTION_OVERLAY_REL);
  if (!existsSync(overlayPath)) {
    errors.push(`${PRODUCTION_OVERLAY_REL}: missing (PRC-M311 / PRC-M530 production overlay)`);
  } else {
    try {
      const {
        compose: overlay,
        portTags,
        volumeTags,
      } = parseProductionOverlay(readFileSync(overlayPath, 'utf8'));
      errors.push(...checkProductionOverlay({ base: compose, overlay, portTags, volumeTags }));
    } catch (err) {
      errors.push(`${PRODUCTION_OVERLAY_REL}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length > 0) {
    console.error('check-compose-contract: FAIL');
    for (const e of errors) console.error(`  ${e}`);
    return 1;
  }
  console.log('check-compose-contract: PASS');
  return 0;
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  process.exit(main(process.argv.slice(2)));
}
