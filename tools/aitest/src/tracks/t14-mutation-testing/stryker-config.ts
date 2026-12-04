/**
 * Writes the per-target Stryker config (JSON) into AITEST_OUT_DIR/<target>/.
 *
 * Stryker runs with the package dir as cwd, so the sandbox (`.stryker-tmp`
 * inside the package, removed after the run) resolves the package's own
 * node_modules and the hoisted root ones exactly like `vitest run` does.
 * Plugins are loaded by absolute path from tools/aitest, which declares the
 * Stryker dependencies once (foundation usage §1).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { MutationTarget } from './targets.js';

export interface StrykerConfigOptions {
  repoRoot: string;
  /** Per-target output dir (absolute). */
  targetOutDir: string;
  concurrency: number;
  timeoutMs?: number;
  /** Absolute path of the vitest-runner plugin entry. */
  vitestRunnerPlugin: string;
  incremental?: boolean;
}

export interface StrykerConfig {
  $schema?: string;
  testRunner: 'vitest';
  plugins: string[];
  vitest: { configFile?: string; related: boolean };
  mutate: string[];
  reporters: string[];
  jsonReporter: { fileName: string };
  clearTextReporter: { reportMutants: boolean; reportTests: boolean; logTests: boolean };
  concurrency: number;
  timeoutMS: number;
  timeoutFactor: number;
  coverageAnalysis: 'perTest';
  incremental: boolean;
  incrementalFile: string;
  tempDirName: string;
  cleanTempDir: 'always';
  checkers: string[];
  logLevel: 'info';
  fileLogLevel: 'off';
  allowConsoleColors: false;
  thresholds: { high: number; low: number; break: null };
}

export function vitestRunnerPluginPath(repoRoot: string): string {
  const req = createRequire(join(repoRoot, 'tools/aitest/package.json'));
  return req.resolve('@stryker-mutator/vitest-runner');
}

export function strykerBin(repoRoot: string): string {
  return join(repoRoot, 'tools/aitest/node_modules/@stryker-mutator/core/bin/stryker.js');
}

export function defaultVitestConfig(t: MutationTarget, repoRoot: string): string | undefined {
  if (t.vitestConfig) return t.vitestConfig;
  for (const f of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js']) {
    if (existsSync(join(repoRoot, t.packageDir, f))) return f;
  }
  return undefined;
}

export function buildStrykerConfig(t: MutationTarget, o: StrykerConfigOptions): StrykerConfig {
  const configFile = defaultVitestConfig(t, o.repoRoot);
  return {
    testRunner: 'vitest',
    plugins: [o.vitestRunnerPlugin],
    // related: only the test files that import the mutated sources run per mutant.
    vitest: { ...(configFile ? { configFile } : {}), related: true },
    mutate: [...t.mutate],
    reporters: ['json', 'clear-text', 'progress-append-only'],
    jsonReporter: { fileName: join(o.targetOutDir, 'mutation.json') },
    // The score table only; survivors.csv lists every undetected mutant.
    clearTextReporter: { reportMutants: false, reportTests: false, logTests: false },
    concurrency: o.concurrency,
    timeoutMS: o.timeoutMs ?? 60_000,
    timeoutFactor: 1.5,
    coverageAnalysis: 'perTest',
    incremental: o.incremental ?? true,
    incrementalFile: join(o.targetOutDir, 'stryker-incremental.json'),
    tempDirName: '.stryker-tmp',
    cleanTempDir: 'always',
    // No TypeScript checker: vitest transpiles without type checks, the same as the unit job.
    checkers: [],
    logLevel: 'info',
    fileLogLevel: 'off',
    allowConsoleColors: false,
    // The harness applies the ratchet (targets.json minScore); Stryker never fails the run on score.
    thresholds: { high: 80, low: 60, break: null },
  };
}

export function writeStrykerConfig(t: MutationTarget, o: StrykerConfigOptions): string {
  mkdirSync(o.targetOutDir, { recursive: true });
  const file = join(o.targetOutDir, 'stryker.config.json');
  writeFileSync(file, `${JSON.stringify(buildStrykerConfig(t, o), null, 2)}\n`);
  return file;
}

/**
 * Child env for Stryker: no database or Redis URL, so every `*.live.test.ts`
 * self-skips (they all gate on DATABASE_URL / MIGRATOR_DATABASE_URL), matching
 * the unit job that excludes live tests.
 */
export function strykerEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parent)) {
    if (/DATABASE_URL$|^REDIS_URL$|^PG(HOST|PORT|USER|PASSWORD|DATABASE)$/.test(k)) continue;
    env[k] = v;
  }
  env['FORCE_COLOR'] = '0';
  return env;
}
