/**
 * PRC-M409 — table → owning-service registry for the DoD checks.
 *
 * Owner decision 2026-11-21: generate the table-ownership source from
 * `db/runtime-table-privileges.json` plus CODEOWNERS paths, instead of
 * hand-maintaining it. The registry is rebuilt on every run, so it cannot
 * drift from the sources:
 *
 *   - Table universe: every key of `tables` in db/runtime-table-privileges.json
 *     (the W1-DATA-11 catalogue every public table must appear in).
 *   - Owning service: the one `packages/backend/<service>` package whose
 *     production sources write the table (INSERT INTO / UPDATE / DELETE FROM).
 *     A table written by several packages is `shared`; a table no package
 *     writes is `unowned`. Neither is assigned to a service.
 *   - Accountable owner: the CODEOWNERS owners of `packages/backend/<service>/`
 *     (last matching rule wins, as GitHub resolves it).
 *
 * Dependency-free (node: built-ins only).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { findFiles, isProductionTsFile, safeReadFile } from './fs-utils.mjs';
import { BACKEND_DIR, REPO_ROOT, getBackendServiceName } from './paths.mjs';

export const TABLE_PRIVILEGES_FILE = resolve(REPO_ROOT, 'db/runtime-table-privileges.json');
export const CODEOWNERS_FILE = resolve(REPO_ROOT, '.github/CODEOWNERS');

/** Table names listed in db/runtime-table-privileges.json (lower-case). */
export function loadRuntimeTables(path = TABLE_PRIVILEGES_FILE) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  if (!doc || typeof doc.tables !== 'object' || doc.tables === null) {
    throw new Error(`${path}: missing "tables" map`);
  }
  return new Set(Object.keys(doc.tables).map((t) => t.toLowerCase()));
}

/** Parse CODEOWNERS text into ordered `{ pattern, owners }` rules. */
export function parseCodeowners(text) {
  const rules = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    rules.push({ pattern, owners });
  }
  return rules;
}

function patternMatches(pattern, relPath) {
  if (pattern === '*') return true;
  const anchored = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  if (anchored.endsWith('/')) return relPath.startsWith(anchored);
  if (anchored.includes('*')) {
    const re = new RegExp(
      `^${anchored.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}(?:/|$)`,
    );
    return re.test(relPath);
  }
  return relPath === anchored || relPath.startsWith(`${anchored}/`);
}

/** Owners of a repo-relative path: the last matching CODEOWNERS rule wins. */
export function codeownersFor(relPath, rules) {
  let owners = [];
  for (const rule of rules) {
    if (patternMatches(rule.pattern, relPath)) owners = rule.owners;
  }
  return owners;
}

const WRITE_RE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:public\.)?"?([A-Za-z_]\w*)"?/gi;

/** Tables (from `tables`) that a source text writes. */
export function writtenTables(text, tables) {
  const out = new Set();
  let m;
  WRITE_RE.lastIndex = 0;
  while ((m = WRITE_RE.exec(text)) !== null) {
    const table = m[1].toLowerCase();
    if (tables.has(table)) out.add(table);
  }
  return out;
}

/**
 * Build the registry.
 *
 * @param {{ backendDir?: string, tablePrivilegesFile?: string, codeownersFile?: string }} [opts]
 * @returns {Promise<Map<string, { service: string | null, status: 'owned' | 'shared' | 'unowned', writers: string[], codeowners: string[] }>>}
 */
export async function buildTableOwnership({
  backendDir = BACKEND_DIR,
  tablePrivilegesFile = TABLE_PRIVILEGES_FILE,
  codeownersFile = CODEOWNERS_FILE,
} = {}) {
  const tables = loadRuntimeTables(tablePrivilegesFile);
  const rules = parseCodeowners(readFileSync(codeownersFile, 'utf8'));
  /** @type {Map<string, Set<string>>} */
  const writers = new Map();
  for (const file of await findFiles(backendDir, (name) => isProductionTsFile(name))) {
    const service = getBackendServiceName(file, backendDir);
    if (!service) continue;
    for (const table of writtenTables(await safeReadFile(file), tables)) {
      if (!writers.has(table)) writers.set(table, new Set());
      writers.get(table).add(service);
    }
  }
  const registry = new Map();
  for (const table of [...tables].sort()) {
    const ws = [...(writers.get(table) ?? [])].sort();
    const service = ws.length === 1 ? ws[0] : null;
    // Backend packages live at packages/backend/<service>/ (the CODEOWNERS path).
    const pkgPath = service ? `packages/backend/${service}/` : null;
    registry.set(table, {
      service,
      status: ws.length === 1 ? 'owned' : ws.length > 1 ? 'shared' : 'unowned',
      writers: ws,
      codeowners: pkgPath ? codeownersFor(pkgPath, rules) : [],
    });
  }
  return registry;
}
