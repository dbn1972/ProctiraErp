/**
 * Parses Stryker's mutation.json (mutation-testing-report-schema v2) into
 * per-target counts, the mutation score and the list of undetected mutants.
 *
 * Score = (killed + timeout) / (killed + timeout + survived + noCoverage), the
 * Stryker definition. Compile/runtime errors and ignored mutants are excluded.
 */
import { readFileSync } from 'node:fs';

export type MutantStatus =
  | 'Killed'
  | 'Survived'
  | 'NoCoverage'
  | 'Timeout'
  | 'CompileError'
  | 'RuntimeError'
  | 'Ignored'
  | 'Pending';

interface Position {
  line: number;
  column: number;
}

export interface RawMutant {
  id: string;
  mutatorName: string;
  replacement?: string;
  location: { start: Position; end: Position };
  status: MutantStatus;
  statusReason?: string;
  coveredBy?: string[];
  killedBy?: string[];
}

export interface RawReport {
  schemaVersion?: string;
  files: Record<string, { source: string; mutants: RawMutant[] }>;
}

export interface Counts {
  killed: number;
  survived: number;
  timeout: number;
  noCoverage: number;
  compileError: number;
  runtimeError: number;
  ignored: number;
  pending: number;
  total: number;
  /** killed + timeout + survived + noCoverage */
  valid: number;
  /** killed + timeout */
  detected: number;
}

export interface Undetected {
  file: string;
  line: number;
  column: number;
  status: 'Survived' | 'NoCoverage';
  mutator: string;
  original: string;
  replacement: string;
  /** Full source line of the mutant start. */
  sourceLine: string;
}

export interface TargetReport {
  counts: Counts;
  /** 0-100, or null when the target produced no valid mutants. */
  score: number | null;
  /** Score over covered mutants only (excludes NoCoverage). */
  coveredScore: number | null;
  perFile: Record<string, { counts: Counts; score: number | null }>;
  undetected: Undetected[];
}

export function emptyCounts(): Counts {
  return {
    killed: 0,
    survived: 0,
    timeout: 0,
    noCoverage: 0,
    compileError: 0,
    runtimeError: 0,
    ignored: 0,
    pending: 0,
    total: 0,
    valid: 0,
    detected: 0,
  };
}

const KEY: Record<MutantStatus, keyof Counts> = {
  Killed: 'killed',
  Survived: 'survived',
  Timeout: 'timeout',
  NoCoverage: 'noCoverage',
  CompileError: 'compileError',
  RuntimeError: 'runtimeError',
  Ignored: 'ignored',
  Pending: 'pending',
};

export function addStatus(c: Counts, s: MutantStatus): void {
  const key = KEY[s];
  if (!key) throw new Error(`unknown mutant status ${String(s)}`);
  c[key]++;
  c.total++;
  if (s === 'Killed' || s === 'Timeout') c.detected++;
  if (s === 'Killed' || s === 'Timeout' || s === 'Survived' || s === 'NoCoverage') c.valid++;
}

export function mergeCounts(a: Counts, b: Counts): Counts {
  const out = emptyCounts();
  for (const k of Object.keys(out) as Array<keyof Counts>) out[k] = a[k] + b[k];
  return out;
}

export function scoreOf(c: Counts): number | null {
  return c.valid > 0 ? round1((100 * c.detected) / c.valid) : null;
}

export function coveredScoreOf(c: Counts): number | null {
  const covered = c.valid - c.noCoverage;
  return covered > 0 ? round1((100 * c.detected) / covered) : null;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/** Text between two 1-based (line, column) positions of `source`. */
export function sliceSource(source: string, start: Position, end: Position): string {
  const lines = source.split('\n');
  if (start.line === end.line) {
    return (lines[start.line - 1] ?? '').slice(start.column - 1, end.column - 1);
  }
  const parts = [(lines[start.line - 1] ?? '').slice(start.column - 1)];
  for (let l = start.line + 1; l < end.line; l++) parts.push(lines[l - 1] ?? '');
  parts.push((lines[end.line - 1] ?? '').slice(0, end.column - 1));
  return parts.join('\n');
}

/** Report file keys are absolute (or cwd-relative); keep the path from `src/`. */
export function relativeSourcePath(file: string): string {
  const i = file.lastIndexOf('/src/');
  return i >= 0 ? file.slice(i + 1) : file;
}

export function parseReport(raw: RawReport): TargetReport {
  if (!raw || typeof raw !== 'object' || !raw.files)
    throw new Error('not a Stryker mutation report');
  const counts = emptyCounts();
  const perFile: TargetReport['perFile'] = {};
  const undetected: Undetected[] = [];
  for (const [rawFile, entry] of Object.entries(raw.files)) {
    const file = relativeSourcePath(rawFile);
    const fc = emptyCounts();
    const srcLines = entry.source.split('\n');
    for (const m of entry.mutants) {
      addStatus(fc, m.status);
      if (m.status === 'Survived' || m.status === 'NoCoverage') {
        undetected.push({
          file,
          line: m.location.start.line,
          column: m.location.start.column,
          status: m.status,
          mutator: m.mutatorName,
          original: sliceSource(entry.source, m.location.start, m.location.end),
          replacement: m.replacement ?? '',
          sourceLine: (srcLines[m.location.start.line - 1] ?? '').trim(),
        });
      }
    }
    perFile[file] = { counts: fc, score: scoreOf(fc) };
    Object.assign(counts, mergeCounts(counts, fc));
  }
  undetected.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return {
    counts,
    score: scoreOf(counts),
    coveredScore: coveredScoreOf(counts),
    perFile,
    undetected,
  };
}

export function readReport(file: string): TargetReport {
  return parseReport(JSON.parse(readFileSync(file, 'utf8')) as RawReport);
}
