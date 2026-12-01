#!/usr/bin/env node
/**
 * prod-readiness Track 2 — docs/operations/secrets-inventory.md must list every
 * secret name the deploy paths use, and must never contain a value.
 *
 * Names collected (each must appear in the doc as `NAME`):
 *   - externalSecret.serviceKeys / optionalServiceKeys of every service in
 *     infrastructure/helm/proctira-service/values.yaml;
 *   - NOT_FROM_SHARED_BUNDLE of tools/scripts/check-gateway-secret-allowlist.mjs;
 *   - `secrets.X` used by .github/workflows/deploy.yml and rollback.yml
 *     (GITHUB_TOKEN excluded: GitHub issues it per run), plus the
 *     secret-adjacent `vars.X` in WORKFLOW_VARS. Other `vars.X` are plain
 *     settings and are not required here, so a workflow can add one without
 *     editing this inventory;
 *   - Secret keys the proctira-platform templates read (literal `key: X` in a
 *     secretKeyRef, the chart-managed Secret's stringData and the DR key defaults);
 *   - Alertmanager receiver env read by infra/observability/render-alertmanager.sh;
 *   - EXTRA_NAMES below (secrets outside those files).
 *
 * Value-shaped content fails: `=` followed by 16+ non-space characters, or a
 * PEM private-key header.
 *
 *   node tools/scripts/check-secrets-inventory.mjs [--root <repo>]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { NOT_FROM_SHARED_BUNDLE } from './check-gateway-secret-allowlist.mjs';

export const INVENTORY = 'docs/operations/secrets-inventory.md';

/** Secrets that live outside the scanned files; each must stay documented. */
export const EXTRA_NAMES = Object.freeze([
  'METRICS_BEARER_TOKEN', // k8s Secret proctira-metrics (thin chart metrics.bearerTokenSecret)
  'BACKUP_AGE_IDENTITY', // operator-held restore key (tools/scripts/backup-crypto.sh)
  'INSTALL_BOOTSTRAP_SECRET', // install-wizard operator secret
  'CONTACT_WEBHOOK_URL', // public-website contact sink (may carry a token)
  'OTEL_EXPORTER_OTLP_HEADERS', // collector auth headers, when used
]);

/** Non-secret workflow variables that select secret stores or Secrets. */
export const WORKFLOW_VARS = Object.freeze([
  'EXTERNAL_SECRET_STORE', // ClusterSecretStore name (deploy.yml fails closed when unset)
  'PLATFORM_EXISTING_SECRET', // platform Secret name
]);
const VALUE_SHAPED = [
  { re: /=\s*[^\s=`|]{16,}/, why: '`=` followed by 16+ non-space characters' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: 'PEM private key header' },
];

function readText(root, rel) {
  return readFileSync(join(root, rel), 'utf8');
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

/** Workflow secret names, plus WORKFLOW_VARS when used (deploy + rollback). */
export function workflowNames(text) {
  const names = new Set();
  for (const m of String(text).matchAll(/\b(secrets|vars)\.([A-Z][A-Z0-9_]+)/g)) {
    const [, kind, name] = m;
    if (kind === 'secrets' ? name !== 'GITHUB_TOKEN' : WORKFLOW_VARS.includes(name)) {
      names.add(name);
    }
  }
  return names;
}

/** Secret keys the platform chart templates read or write. */
export function platformSecretKeys(root) {
  const names = new Set();
  const tdir = join(root, 'infrastructure/helm/proctira-platform/templates');
  for (const file of walk(tdir)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(
      /secretKeyRef:\s*\n(?:\s+[a-z]+:.*\n)*?\s+key:\s*([A-Z][A-Z0-9_]+)\s*$/gm,
    )) {
      names.add(m[1]);
    }
    if (/templates\/secret\.yaml$/.test(file)) {
      for (const m of text.matchAll(/^ {2}([A-Z][A-Z0-9_]+):\s*\{\{/gm)) names.add(m[1]);
    }
  }
  return names;
}

/** DR key defaults from platform values (templated secretKeyRef keys). */
export function platformDrDefaults(values) {
  const dr = values?.dr ?? {};
  return [
    dr.databaseUrlSecretKey,
    dr.backup?.encrypt?.secretKey,
    dr.phiRetention?.databaseUrlSecretKey,
  ].filter((n) => typeof n === 'string' && n);
}

/** Alertmanager receiver env names (ROUTE_* are computed, not inputs). */
export function alertmanagerNames(text) {
  const names = new Set();
  for (const m of String(text).matchAll(/\$\{([A-Z][A-Z0-9_]+)/g)) {
    if (!/^ROUTE_/.test(m[1])) names.add(m[1]);
  }
  return names;
}

/** Names from the thin chart serviceKeys / optionalServiceKeys maps. */
export function chartKeyNames(values) {
  const names = new Set();
  const es = values?.externalSecret ?? {};
  for (const map of [es.serviceKeys, es.optionalServiceKeys]) {
    for (const list of Object.values(map ?? {})) {
      for (const n of list ?? []) names.add(n);
    }
  }
  return names;
}

/** Pure check: returns error strings. */
export function checkInventory(doc, requiredNames) {
  const errors = [];
  for (const name of [...requiredNames].sort()) {
    if (!doc.includes(`\`${name}\``)) {
      errors.push(`${INVENTORY} does not list \`${name}\``);
    }
  }
  String(doc)
    .split(/\r?\n/)
    .forEach((line, i) => {
      for (const { re, why } of VALUE_SHAPED) {
        if (re.test(line)) errors.push(`${INVENTORY}:${i + 1} looks like a secret value (${why})`);
      }
    });
  return errors;
}

async function loadYaml(root) {
  const store = join(root, 'node_modules/.pnpm');
  let entries = [];
  try {
    entries = readdirSync(store)
      .filter((d) => /^js-yaml@4\.\d+\.\d+$/.test(d))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch {
    /* no pnpm store */
  }
  const candidates = [
    ...entries.map((d) => join(store, d, 'node_modules/js-yaml/dist/js-yaml.mjs')),
    join(root, 'node_modules/js-yaml/dist/js-yaml.mjs'),
  ];
  for (const c of candidates) {
    try {
      return await import(pathToFileURL(c).href);
    } catch {
      /* try next */
    }
  }
  throw new Error('Unable to locate js-yaml. Run `pnpm install` first.');
}

/** Every name the inventory must list, from the repository at `root`. */
export async function requiredNames(root) {
  const yaml = await loadYaml(root);
  const thin = yaml.load(readText(root, 'infrastructure/helm/proctira-service/values.yaml'));
  const platform = yaml.load(readText(root, 'infrastructure/helm/proctira-platform/values.yaml'));
  const names = new Set([
    ...chartKeyNames(thin),
    ...Object.keys(NOT_FROM_SHARED_BUNDLE),
    ...workflowNames(readText(root, '.github/workflows/deploy.yml')),
    ...workflowNames(readText(root, '.github/workflows/rollback.yml')),
    ...platformSecretKeys(root),
    ...platformDrDefaults(platform),
    ...alertmanagerNames(readText(root, 'infra/observability/render-alertmanager.sh')),
    ...EXTRA_NAMES,
  ]);
  return names;
}

const isMain = import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href;
if (isMain) {
  const i = process.argv.indexOf('--root');
  const root = resolve(i === -1 ? process.cwd() : process.argv[i + 1]);
  const names = await requiredNames(root);
  const errors = checkInventory(readText(root, INVENTORY), names);
  if (errors.length > 0) {
    console.error('check-secrets-inventory: FAIL');
    for (const e of errors) console.error(`  ${e}`);
    process.exit(1);
  }
  console.log(
    `check-secrets-inventory: PASS (${names.size} names listed, no value-shaped content)`,
  );
}
