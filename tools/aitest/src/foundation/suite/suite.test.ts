import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../repo.js';

import { listSuites } from '../../../bin/list-suites.mjs';

import { discoverSuites, suitesForCadence } from './discover.js';
import { resolveStackPaths, stateForTeardown, suiteCommand, suiteEnv } from './runner.js';
import type { StackState } from '../stack/types.js';
import { validateSuiteSpec, type SuiteSpec } from './spec.js';

const root = repoRootFromHere();

describe('suite discovery', () => {
  it('finds the foundation suites and agrees with bin/list-suites.mjs', () => {
    const suites = discoverSuites(root);
    expect(suites.map((s) => s.id)).toContain('foundation-smoke');
    for (const cadence of ['nightly', 'weekly'] as const) {
      expect(listSuites(`${root}/tools/aitest`, cadence)).toEqual(
        suitesForCadence(suites, cadence).map((s) => s.id),
      );
      expect(suitesForCadence(suites, cadence).length).toBeGreaterThan(0);
    }
  });

  it('validates specs', () => {
    const ok = {
      id: 'x',
      title: 't',
      cadence: ['nightly'],
      reason: 'r',
      unit: 'foundation',
      profile: 'core',
      runner: 'vitest',
      include: ['a'],
      timeoutMinutes: 5,
    };
    expect(validateSuiteSpec(ok, 'f').id).toBe('x');
    expect(validateSuiteSpec({ ...ok, cadence: 'script' }, 'f').cadence).toBe('script');
    for (const bad of [
      { ...ok, id: 'Bad' },
      { ...ok, cadence: ['daily'] },
      { ...ok, reason: '' },
      { ...ok, profile: 'huge' },
      { ...ok, runner: 'node' },
      { ...ok, include: [] },
      { ...ok, timeoutMinutes: 301 },
    ]) {
      expect(() => validateSuiteSpec(bad, 'f')).toThrow(/^f: /);
    }
  });

  it('builds runner commands', () => {
    const spec = { runner: 'vitest', include: ['src/tracks/t02/x.aitest.ts'] } as SuiteSpec;
    expect(suiteCommand(spec, '/a')).toEqual({
      cmd: '/a/node_modules/.bin/vitest',
      args: ['run', '--config', 'vitest.aitest.config.ts', 'src/tracks/t02/x.aitest.ts'],
    });
    expect(suiteCommand({ ...spec, runner: 'playwright' }, '/a').args.slice(0, 3)).toEqual([
      'test',
      '-c',
      'playwright.aitest.config.ts',
    ]);
    expect(
      suiteCommand({ ...spec, runner: 'node', entry: 'src/tracks/t06/run.ts' }, '/a').args,
    ).toEqual(['--import', 'tsx', 'src/tracks/t06/run.ts']);
  });
  it('resolves stack node-option files relative to tools/aitest', () => {
    const aitestDir = join(repoRootFromHere(), 'tools/aitest');
    const out = resolveStackPaths(
      {
        serviceNodeOptions: {
          gateway: [
            '--import',
            'src/tracks/t06-compressed-year/clock-preload.mjs',
            '--no-warnings',
          ],
          gateway2: ['--import', '/abs/x.mjs', '--import', 'tsx'],
        },
        serviceEnv: { gateway: { A: 'b' } },
      },
      aitestDir,
    );
    expect(out?.serviceNodeOptions?.gateway).toEqual([
      '--import',
      join(aitestDir, 'src/tracks/t06-compressed-year/clock-preload.mjs'),
      '--no-warnings',
    ]);
    expect(out?.serviceNodeOptions?.gateway2).toEqual([
      '--import',
      '/abs/x.mjs',
      '--import',
      'tsx',
    ]);
    expect(out?.serviceEnv).toEqual({ gateway: { A: 'b' } });
    expect(resolveStackPaths(undefined, aitestDir)).toBeUndefined();
  });

  it('treats spec env as defaults the caller can override', () => {
    const spec = {
      env: { AITEST_X_DEFAULT: 'spec', AITEST_X_OVERRIDE: 'spec' },
    } as unknown as SuiteSpec;
    const state = { stateFile: '/s.json', profile: 'none' } as unknown as StackState;
    process.env['AITEST_X_OVERRIDE'] = 'caller';
    try {
      const env = suiteEnv(spec, state, '/out');
      expect(env['AITEST_X_DEFAULT']).toBe('spec');
      expect(env['AITEST_X_OVERRIDE']).toBe('caller');
      expect(env['AITEST_OUT_DIR']).toBe('/out');
    } finally {
      delete process.env['AITEST_X_OVERRIDE'];
    }
  });
});

describe('stateForTeardown', () => {
  it('prefers the state file (services restarted by the suite) over the in-memory state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aitest-teardown-'));
    try {
      const stateFile = join(dir, 'state.json');
      const old = {
        stateFile,
        services: { gateway: { pid: 111, port: 1, log: 'x' } },
      } as unknown as StackState;
      expect(stateForTeardown(old)).toBe(old);
      writeFileSync(
        stateFile,
        JSON.stringify({ ...old, services: { gateway: { pid: 222, port: 1, log: 'x' } } }),
      );
      expect(stateForTeardown(old).services.gateway?.pid).toBe(222);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
