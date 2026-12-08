/**
 * PRC-L253 — the classifier in public/sw.js is generated from pickStrategy.ts
 * by scripts/gen-sw-classifier.mjs. This test regenerates it in memory and
 * fails when the committed sw.js differs, so a rule change that skips
 * `pnpm --filter @proctira/web gen:sw` cannot merge.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import * as gen from '../../../scripts/gen-sw-classifier.mjs';

interface Generator {
  SOURCE_PATH: string;
  SW_PATH: string;
  renderServiceWorker(sw: string, classifier: string): Promise<string>;
  transpileClassifier(source: string): string;
}
const { SOURCE_PATH, SW_PATH, renderServiceWorker, transpileClassifier } = gen as Generator;

describe('generated service-worker classifier (PRC-L253)', () => {
  it('public/sw.js matches a fresh generation from pickStrategy.ts', async () => {
    const sw = readFileSync(SW_PATH, 'utf8');
    const rendered = await renderServiceWorker(sw, readFileSync(SOURCE_PATH, 'utf8'));
    expect(rendered).toBe(sw);
  });

  it('a rule change in pickStrategy.ts makes the committed sw.js stale', async () => {
    const sw = readFileSync(SW_PATH, 'utf8');
    const changed = readFileSync(SOURCE_PATH, 'utf8').replace(
      "'/api/v1/tenant/branding'",
      "'/api/v1/tenant/branding', '/api/v1/drifted'",
    );
    const rendered = await renderServiceWorker(sw, changed);
    expect(rendered).not.toBe(sw);
    expect(rendered).toContain("'/api/v1/drifted'");
  });

  it('emits plain script JavaScript (no types, no module syntax)', () => {
    const js = transpileClassifier(readFileSync(SOURCE_PATH, 'utf8'));
    expect(js).toContain('function pickStrategy(method, url)');
    expect(js).not.toMatch(/^export /m);
    expect(js).not.toMatch(/: string|interface HeaderReader/);
  });
});
