/**
 * Runs web-guards-eval.ts in a Node + tsx child process (the web `@/` alias
 * needs a resolve hook vitest cannot install) and returns its decisions.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PageGuards, WebGuardDecision } from './web-guard-model.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export interface WebGuardInput {
  repoRoot: string;
  principals: Array<{ key: string; claims: Record<string, unknown> }>;
  pages: Array<{ route: string; file: string; url: string }>;
}

export interface WebGuardMatrix {
  publicPaths: string[];
  pages: Record<string, PageGuards>;
  decisions: Record<string, Record<string, WebGuardDecision>>;
}

export function evaluateWebGuards(input: WebGuardInput): WebGuardMatrix {
  const dir = mkdtempSync(join(tmpdir(), 'aitest-t01-web-'));
  try {
    const file = join(dir, 'input.json');
    writeFileSync(file, JSON.stringify(input));
    const r = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        join(HERE, 'web-alias-register.mjs'),
        join(HERE, 'web-guards-eval.ts'),
        file,
      ],
      {
        cwd: join(input.repoRoot, 'tools/aitest'),
        env: { ...process.env, AITEST_WEB_SRC: join(input.repoRoot, 'apps/web/src') },
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        timeout: 300_000,
      },
    );
    if (r.status !== 0) {
      throw new Error(
        `web guard evaluator failed (${String(r.status)}): ${(r.stderr ?? '').slice(-2000)}`,
      );
    }
    return JSON.parse(r.stdout) as WebGuardMatrix;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
