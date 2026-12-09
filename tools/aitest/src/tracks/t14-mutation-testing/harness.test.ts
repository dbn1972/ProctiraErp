import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../../foundation/index.js';

import { parseReport, scoreOf, sliceSource, type RawReport } from './mutation-report.js';
import { buildStrykerConfig, strykerEnv } from './stryker-config.js';
import { areaSummaries, renderSummaryMd, type TargetSummary } from './summary.js';
import {
  AREAS,
  budgetedTimeoutMs,
  loadTargets,
  missingFiles,
  mutatedFiles,
  selectTargets,
  validateTargets,
  type MutationTarget,
} from './targets.js';
import {
  csvCell,
  rankAll,
  rankSurvivor,
  survivorsCsv,
  SURVIVORS_HEADER,
} from './triage-survivors.js';

const repoRoot = repoRootFromHere();

const target = (over: Partial<MutationTarget> = {}): MutationTarget => ({
  id: 'fees',
  area: 'fees',
  packageDir: 'packages/backend/fees',
  mutate: ['src/fees-service.ts', 'src/x.ts:10-20'],
  minScore: 50,
  ...over,
});

describe('t14 targets.json', () => {
  const targets = loadTargets();

  it('covers every critical area named by the brief', () => {
    expect(new Set(targets.map((t) => t.area))).toEqual(new Set(AREAS));
  });

  it('names only source files that exist on this commit', () => {
    for (const t of targets) expect(missingFiles(t, repoRoot), t.id).toEqual([]);
  });

  it('rejects test files, bad package dirs, duplicates and out-of-range floors', () => {
    const bad = (t: Partial<MutationTarget>[]) => () => validateTargets({ targets: t });
    expect(bad([target({ mutate: ['src/a.test.ts'] })])).toThrow(/test file/);
    expect(bad([target({ mutate: ['lib/a.ts'] })])).toThrow(/start with src/);
    expect(bad([target({ packageDir: '../etc' })])).toThrow(/packageDir/);
    expect(bad([target(), target()])).toThrow(/duplicate/);
    expect(bad([target({ minScore: 101 })])).toThrow(/minScore/);
    expect(bad([target({ area: 'hostel' as never })])).toThrow(/area/);
  });

  it('selects by target id or area and refuses unknown names', () => {
    const all = [target(), target({ id: 'payroll', area: 'payroll' })];
    expect(selectTargets(all, undefined)).toHaveLength(2);
    expect(selectTargets(all, 'all')).toHaveLength(2);
    expect(selectTargets(all, 'payroll').map((t) => t.id)).toEqual(['payroll']);
    expect(selectTargets(all, ' fees , payroll ').map((t) => t.id)).toEqual(['fees', 'payroll']);
    expect(() => selectTargets(all, 'fess')).toThrow(/unknown/);
  });

  it('strips line ranges when listing mutated files', () => {
    expect(
      mutatedFiles(target({ mutate: ['src/a.ts:1-9', 'src/a.ts:20-30', 'src/b.ts'] })),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('t14 run budget', () => {
  it('cuts the per-target limit to the time left and refuses to start past the deadline', () => {
    expect(budgetedTimeoutMs(150, 1_000, 500)).toBe(150);
    expect(budgetedTimeoutMs(150, 1_000, 900)).toBe(100);
    expect(budgetedTimeoutMs(150, 1_000, 1_000)).toBe(0);
    expect(budgetedTimeoutMs(150, 1_000, 2_000)).toBe(0);
  });

  it('ends inside the suite limit, which ends inside the CI job limit', () => {
    const [suite] = JSON.parse(
      readFileSync(
        join(repoRoot, 'tools/aitest/src/tracks/t14-mutation-testing/suite.json'),
        'utf8',
      ),
    ) as Array<{ timeoutMinutes: number; env: Record<string, string> }>;
    const budget = Number(suite!.env['AITEST_T14_TOTAL_BUDGET_MIN']);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThan(suite!.timeoutMinutes);
    const yml = readFileSync(join(repoRoot, '.github/workflows/aitest-scheduled.yml'), 'utf8');
    const job = /\n {2}suite:\n[\s\S]*?timeout-minutes: (\d+)/.exec(yml);
    expect(job).not.toBeNull();
    expect(suite!.timeoutMinutes).toBeLessThan(Number(job![1]));
  });
});

describe('t14 Stryker config', () => {
  const cfg = buildStrykerConfig(target(), {
    repoRoot,
    targetOutDir: '/out/fees',
    concurrency: 3,
    vitestRunnerPlugin: '/abs/vitest-runner/index.js',
  });

  it('runs vitest with perTest coverage, the package config and related tests only', () => {
    expect(cfg.testRunner).toBe('vitest');
    expect(cfg.coverageAnalysis).toBe('perTest');
    expect(cfg.vitest).toEqual({ configFile: 'vitest.config.ts', related: true });
    expect(cfg.plugins).toEqual(['/abs/vitest-runner/index.js']);
    expect(cfg.mutate).toEqual(['src/fees-service.ts', 'src/x.ts:10-20']);
  });

  it('keeps reports and the incremental file in the out dir and never breaks on score', () => {
    expect(cfg.jsonReporter.fileName).toBe('/out/fees/mutation.json');
    expect(cfg.incrementalFile).toBe('/out/fees/stryker-incremental.json');
    expect(cfg.incremental).toBe(true);
    expect(cfg.thresholds.break).toBeNull();
    expect(cfg.concurrency).toBe(3);
    expect(cfg.cleanTempDir).toBe('always');
    // Sandbox at package depth so `../../` paths in aliases, tsconfig and tests resolve.
    expect(cfg.tempDirName).toBe('../../.stryker-tmp-fees');
    expect(cfg.tsconfigFile).toBe('tsconfig.t14-no-rewrite.json');
    expect(cfg.ignorePatterns).toEqual([]);
    const base = buildStrykerConfig(target(), {
      repoRoot,
      targetOutDir: '/o',
      concurrency: 1,
      vitestRunnerPlugin: '/p',
      ignorePatterns: ['**/*.mutation.test.ts'],
    });
    expect(base.ignorePatterns).toEqual(['**/*.mutation.test.ts']);
  });

  it('omits configFile for a package without a vitest config', () => {
    const c = buildStrykerConfig(target({ packageDir: 'packages/shared/auth' }), {
      repoRoot,
      targetOutDir: '/o',
      concurrency: 1,
      vitestRunnerPlugin: '/p',
    });
    expect(c.vitest).toEqual({ related: true });
  });

  it('drops database and Redis URLs so live tests self-skip', () => {
    const env = strykerEnv({
      DATABASE_URL: 'x',
      MIGRATOR_DATABASE_URL: 'x',
      TEST_DATABASE_URL: 'x',
      REDIS_URL: 'x',
      PGPASSWORD: 'x',
      PATH: '/bin',
    });
    expect(env).toEqual({ PATH: '/bin', FORCE_COLOR: '0' });
  });
});

const SOURCE = [
  'export function f(a: number, b: number) {',
  '  if (a <= b) return a - b;',
  "  throw new Error('bad input');",
  '}',
].join('\n');

const REPORT: RawReport = {
  schemaVersion: '2',
  files: {
    '/repo/packages/backend/fees/src/f.ts': {
      source: SOURCE,
      mutants: [
        {
          id: '1',
          mutatorName: 'EqualityOperator',
          replacement: 'a < b',
          status: 'Survived',
          location: { start: { line: 2, column: 7 }, end: { line: 2, column: 13 } },
        },
        {
          id: '2',
          mutatorName: 'ArithmeticOperator',
          replacement: 'a + b',
          status: 'Killed',
          location: { start: { line: 2, column: 25 }, end: { line: 2, column: 30 } },
        },
        {
          id: '3',
          mutatorName: 'StringLiteral',
          replacement: '""',
          status: 'NoCoverage',
          location: { start: { line: 3, column: 19 }, end: { line: 3, column: 30 } },
        },
        {
          id: '4',
          mutatorName: 'ConditionalExpression',
          replacement: 'true',
          status: 'Timeout',
          location: { start: { line: 2, column: 7 }, end: { line: 2, column: 13 } },
        },
        {
          id: '5',
          mutatorName: 'BlockStatement',
          replacement: '{}',
          status: 'CompileError',
          location: { start: { line: 1, column: 42 }, end: { line: 4, column: 2 } },
        },
      ],
    },
  },
};

describe('t14 mutation.json parser', () => {
  const r = parseReport(REPORT);

  it('counts statuses and computes the Stryker score without error mutants', () => {
    expect(r.counts).toMatchObject({
      killed: 1,
      timeout: 1,
      survived: 1,
      noCoverage: 1,
      compileError: 1,
      total: 5,
      valid: 4,
      detected: 2,
    });
    expect(r.score).toBe(50);
    expect(r.coveredScore).toBe(66.7);
    expect(r.perFile['src/f.ts']?.score).toBe(50);
  });

  it('lists survived and no-coverage mutants with the original text', () => {
    expect(r.undetected.map((u) => [u.status, u.original, u.replacement])).toEqual([
      ['Survived', 'a <= b', 'a < b'],
      ['NoCoverage', "'bad input'", '""'],
    ]);
    expect(r.undetected[0]?.file).toBe('src/f.ts');
    expect(r.undetected[0]?.sourceLine).toBe('if (a <= b) return a - b;');
  });

  it('slices multi-line ranges and reports null score with no valid mutants', () => {
    expect(sliceSource('ab\ncd\nef', { line: 1, column: 2 }, { line: 3, column: 2 })).toBe(
      'b\ncd\ne',
    );
    expect(scoreOf(parseReport({ files: {} }).counts)).toBeNull();
    expect(() => parseReport({} as RawReport)).toThrow(/not a Stryker/);
  });
});

describe('t14 survivor ranking', () => {
  const base = {
    file: 'src/f.ts',
    line: 2,
    column: 7,
    status: 'Survived' as const,
    replacement: 'a < b',
  };

  it('ranks a money boundary comparison high and message text low', () => {
    const boundary = rankSurvivor(
      {
        ...base,
        mutator: 'EqualityOperator',
        original: '<=',
        sourceLine: 'if (amountCents <= paidCents) {',
      },
      'fees',
      'fees',
    );
    expect(boundary.tier).toBe('high');
    expect(boundary.why).toMatch(/limit boundary/);
    const message = rankSurvivor(
      {
        ...base,
        mutator: 'StringLiteral',
        original: "'refund too large'",
        sourceLine: "throw new BusinessRuleError('refund too large');",
      },
      'fees',
      'fees',
    );
    expect(message.tier).toBe('low');
    expect(message.why).toMatch(/message/);
  });

  it('ranks logic off the domain medium and adds weight for no coverage', () => {
    const plain = rankSurvivor(
      { ...base, mutator: 'ConditionalExpression', original: 'x', sourceLine: 'if (x) y();' },
      't',
      'fees',
    );
    expect(plain.tier).toBe('medium');
    const uncovered = rankSurvivor(
      {
        ...base,
        status: 'NoCoverage',
        mutator: 'BlockStatement',
        original: '{}',
        sourceLine: 'if (tenantId !== scope) {',
      },
      't',
      'tenancy',
    );
    expect(uncovered.tier).toBe('high');
    expect(uncovered.why).toMatch(/^no unit test reaches/);
  });

  it('orders by points and writes a quoted CSV', () => {
    const rows = rankAll([
      {
        target: 'a',
        area: 'fees',
        undetected: [
          { ...base, mutator: 'StringLiteral', original: "'x'", sourceLine: 'log.info("x")' },
        ],
      },
      {
        target: 'b',
        area: 'tenancy',
        undetected: [
          {
            ...base,
            mutator: 'EqualityOperator',
            original: '===',
            sourceLine: 'if (row.tenantId === tenantId)',
          },
        ],
      },
    ]);
    expect(rows.map((r) => r.target)).toEqual(['b', 'a']);
    const csv = survivorsCsv(rows).split('\n');
    expect(csv[0]).toBe(SURVIVORS_HEADER);
    expect(csv[1]?.startsWith('1,high,b,tenancy,src/f.ts,2,Survived,EqualityOperator,===')).toBe(
      true,
    );
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });
});

describe('t14 summary', () => {
  const row = (over: Partial<TargetSummary>): TargetSummary => ({
    target: 't',
    area: 'fees',
    packageDir: 'packages/backend/fees',
    mutate: [],
    minScore: 0,
    status: 'ok',
    durationSec: 1,
    counts: parseReport(REPORT).counts,
    score: 50,
    coveredScore: 66.7,
    ...over,
  });

  it('aggregates targets into areas with the pooled score', () => {
    const areas = areaSummaries([
      row({ target: 'a' }),
      row({ target: 'b' }),
      row({ target: 'c', area: 'privacy' }),
    ]);
    expect(areas.map((a) => [a.area, a.targets, a.counts.valid, a.score])).toEqual([
      ['fees', ['a', 'b'], 8, 50],
      ['privacy', ['c'], 4, 50],
    ]);
  });

  it('renders the per-package and per-area tables', () => {
    const md = renderSummaryMd([row({ target: 'fees' })], [], {
      generatedAt: 'now',
      gitSha: 'abc',
    });
    expect(md).toContain(
      '| fees | fees | packages/backend/fees | 4 | 1 | 1 | 1 | 1 | 1 | 50.0% | 66.7% | 0 | ok, 1s |',
    );
    expect(md).toContain('## Score per area');
  });
});
