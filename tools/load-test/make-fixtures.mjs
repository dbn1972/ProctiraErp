#!/usr/bin/env node
/**
 * PRC-L176: build the k6 fixture document from the ids the production-like seed
 * wrote (tools/scripts/seed-prodlike-volume.sh FIXTURE_OUT=...) plus one bearer
 * token per seeded tenant, so the load test reads real ids and spreads requests
 * over every seeded tenant.
 *
 * Usage:
 *   node tools/load-test/make-fixtures.mjs --ids prodlike-ids.json \
 *     --tokens tokens.json --out fixtures.json
 *   tokens.json: { "<tenant name, e.g. prodlike-1>": "<bearer token>", ... }
 * The output is validated with validateFixtures (≥ 2 tenants, own tokens, UUIDs)
 * and written with mode 0600 (it holds tokens). Tokens are never printed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateFixtures } from './lib.js';

/**
 * @param {{ tenants: Array<Record<string, unknown>> }} ids
 * @param {Record<string, string>} tokens
 */
export function mergeFixtures(ids, tokens) {
  if (!ids || !Array.isArray(ids.tenants)) throw new Error('ids: expected { tenants: [...] }');
  const tenants = ids.tenants.map((t) => {
    const token = tokens?.[String(t.name)];
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error(`tokens: no token for tenant ${t.name}`);
    }
    return { ...t, token };
  });
  return validateFixtures({ tenants });
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
}

const isDirect =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const argv = process.argv.slice(2);
  const [idsPath, tokensPath, out] = [arg(argv, 'ids'), arg(argv, 'tokens'), arg(argv, 'out')];
  if (!idsPath || !tokensPath || !out) {
    console.error(
      'usage: make-fixtures.mjs --ids <ids.json> --tokens <tokens.json> --out <fixtures.json>',
    );
    process.exit(2);
  }
  try {
    const doc = mergeFixtures(
      JSON.parse(readFileSync(idsPath, 'utf8')),
      JSON.parse(readFileSync(tokensPath, 'utf8')),
    );
    writeFileSync(out, JSON.stringify(doc, null, 2), { mode: 0o600 });
    console.log(`make-fixtures: ${doc.tenants.length} tenants -> ${out}`);
  } catch (err) {
    console.error(`make-fixtures: ${err.message}`);
    process.exit(1);
  }
}
