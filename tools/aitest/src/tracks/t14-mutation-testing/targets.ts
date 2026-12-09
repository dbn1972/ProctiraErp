/**
 * t14 mutation targets: loading, validation and selection (targets.json).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AREAS = ['auth-rbac', 'tenancy', 'fees', 'payroll', 'grading', 'privacy'] as const;
export type Area = (typeof AREAS)[number];

export interface MutationTarget {
  id: string;
  area: Area;
  /** Package directory relative to the repo root; Stryker runs with it as cwd. */
  packageDir: string;
  /** Stryker `mutate` patterns relative to packageDir (`file`, glob or `file:start-end`). */
  mutate: string[];
  /** Vitest config relative to packageDir; default: the package's vitest.config.ts if present. */
  vitestConfig?: string;
  /** Ratchet floor for the mutation score (0-100). */
  minScore: number;
}

export const TARGETS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'targets.json');

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const RANGE_RE = /:\d+(?::\d+)?-\d+(?::\d+)?$/;

export function validateTargets(raw: unknown, where = 'targets.json'): MutationTarget[] {
  const doc = raw as { targets?: unknown };
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.targets))
    throw new Error(`${where}: expected { "targets": [...] }`);
  const seen = new Set<string>();
  return doc.targets.map((t, i) => {
    const x = t as Partial<MutationTarget>;
    const fail = (msg: string): never => {
      throw new Error(`${where}: targets[${i}] ${msg}`);
    };
    if (typeof x.id !== 'string' || !ID_RE.test(x.id)) fail('id must be lowercase kebab-case');
    if (seen.has(x.id as string)) fail(`duplicate id ${String(x.id)}`);
    seen.add(x.id as string);
    if (!AREAS.includes(x.area as Area)) fail(`area must be one of ${AREAS.join(', ')}`);
    if (typeof x.packageDir !== 'string' || !/^packages\/[\w-]+\/[\w-]+$/.test(x.packageDir))
      fail('packageDir must be packages/<group>/<name>');
    if (!Array.isArray(x.mutate) || x.mutate.length === 0) fail('mutate must be a non-empty list');
    for (const m of x.mutate as unknown[]) {
      if (typeof m !== 'string' || !m.startsWith('src/'))
        fail(`mutate entry ${String(m)} must start with src/`);
      if (/\.test\.ts|\.live\.|\.aitest\./.test(m as string))
        fail(`mutate entry ${String(m)} names a test file`);
    }
    if (typeof x.minScore !== 'number' || x.minScore < 0 || x.minScore > 100)
      fail('minScore must be 0..100');
    return x as MutationTarget;
  });
}

export function loadTargets(file = TARGETS_FILE): MutationTarget[] {
  return validateTargets(JSON.parse(readFileSync(file, 'utf8')), file);
}

/**
 * `AITEST_T14_TARGETS`: comma list of target ids and/or area names; empty or
 * `all` selects every target. An unknown name is an error, so a typo in a
 * suite env never runs nothing and reports green.
 */
export function selectTargets(all: MutationTarget[], filter: string | undefined): MutationTarget[] {
  const names = (filter ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0 || names.includes('all')) return all;
  for (const n of names) {
    if (!all.some((t) => t.id === n || t.area === n))
      throw new Error(`unknown t14 target or area: ${n}`);
  }
  return all.filter((t) => names.includes(t.id) || names.includes(t.area));
}

/** The source files a target mutates (range suffix removed), relative to packageDir. */
export function mutatedFiles(t: MutationTarget): string[] {
  return [...new Set(t.mutate.map((m) => m.replace(RANGE_RE, '')))];
}

/** Every non-glob mutate entry must exist, so a renamed file fails loudly. */
export function missingFiles(t: MutationTarget, repoRoot: string): string[] {
  return mutatedFiles(t)
    .filter((f) => !/[*?{]/.test(f))
    .filter((f) => !existsSync(join(repoRoot, t.packageDir, f)));
}
/**
 * Time left for the next target under the run's total budget: the per-target
 * limit, cut to what remains before the deadline; 0 means do not start it.
 * The total budget sits below the suite runner's limit (suite.json
 * timeoutMinutes), so this process is still alive to stop Stryker's process
 * group and remove its sandbox when a target runs over.
 */
export function budgetedTimeoutMs(perTargetMs: number, deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.min(perTargetMs, deadlineMs - nowMs));
}
