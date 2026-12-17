#!/usr/bin/env node
/**
 * PRC-L223 — the public-website image builds from digest-pinned base images.
 *
 * apps/public-website/Dockerfile (the file the finding cites) and
 * infrastructure/docker/Dockerfile.nextjs-app (the file tools/scripts/services.json
 * builds public-website from in deploy.yml / release.yml) must pin every
 * external `FROM` to `<image>:<tag>@sha256:<64 hex>`. A build-arg in the image
 * reference (`FROM node:${NODE_VERSION}`) is rejected: it can swap the base at
 * build time and Dependabot (docker ecosystem, PRC-L111) cannot bump it.
 * References to earlier build stages are allowed. The public-website file must
 * also keep documenting its runtime env names (CONTACT_WEBHOOK_URL, STATUS_PROBE_*).
 *
 * Run with: node --test tools/scripts/__tests__/dockerfile-digest-pin.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const FILES = ['apps/public-website/Dockerfile', 'infrastructure/docker/Dockerfile.nextjs-app'];
const PINNED = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

/** Violations for every external FROM that is not digest-pinned. */
export function digestPinViolations(text, file = 'Dockerfile') {
  const out = [];
  const stages = new Set();
  for (const raw of text.split('\n')) {
    const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(raw);
    if (!m) continue;
    const [, image, alias] = m;
    if (stages.has(image.toLowerCase())) {
      if (alias) stages.add(alias.toLowerCase());
      continue;
    }
    if (image.includes('$')) {
      out.push(`${file}: FROM ${image} uses a build-arg; pin a literal image@sha256 digest`);
    } else if (!PINNED.test(image)) {
      out.push(`${file}: FROM ${image} is not pinned to @sha256:<64 hex>`);
    }
    if (alias) stages.add(alias.toLowerCase());
  }
  if (stages.size === 0 && out.length === 0) out.push(`${file}: no FROM instruction found`);
  return out;
}

for (const file of FILES) {
  test(`${file}: every external FROM is digest-pinned`, () => {
    assert.deepEqual(digestPinViolations(readFileSync(join(ROOT, file), 'utf8'), file), []);
  });
}

test('apps/public-website/Dockerfile documents its runtime env names', () => {
  const text = readFileSync(join(ROOT, 'apps/public-website/Dockerfile'), 'utf8');
  for (const name of ['CONTACT_WEBHOOK_URL', 'STATUS_PROBE_']) {
    assert.ok(text.includes(name), `missing runtime env note for ${name}`);
  }
});

test('the checker rejects tag-only, build-arg and malformed digests and allows stage refs', () => {
  const ok = 'node:20-alpine@sha256:' + 'a'.repeat(64);
  assert.deepEqual(digestPinViolations(`FROM ${ok} AS base\nFROM base AS deps\nFROM deps\n`), []);
  for (const bad of [
    'FROM node:20-alpine AS base',
    'ARG NODE_VERSION=20-alpine\nFROM node:${NODE_VERSION} AS base',
    `FROM node@sha256:${'a'.repeat(63)}`,
    `FROM ${ok} AS base\nFROM node:20-alpine AS runner`,
  ]) {
    assert.ok(digestPinViolations(bad).length > 0, bad);
  }
});
