/**
 * Per-target and per-area mutation summary (mutation-summary.json / .md).
 */
import {
  emptyCounts,
  mergeCounts,
  scoreOf,
  coveredScoreOf,
  type Counts,
} from './mutation-report.js';
import { AREAS, type Area } from './targets.js';
import type { RankedSurvivor } from './triage-survivors.js';

export interface TargetSummary {
  target: string;
  area: Area;
  packageDir: string;
  mutate: string[];
  minScore: number;
  /** 'ok' when Stryker completed and wrote a report. */
  status: 'ok' | 'failed';
  note?: string;
  durationSec: number;
  counts: Counts;
  score: number | null;
  coveredScore: number | null;
}

export interface AreaSummary {
  area: Area;
  targets: string[];
  counts: Counts;
  score: number | null;
  coveredScore: number | null;
}

export function areaSummaries(rows: TargetSummary[]): AreaSummary[] {
  const out: AreaSummary[] = [];
  for (const area of AREAS) {
    const mine = rows.filter((r) => r.area === area);
    if (mine.length === 0) continue;
    const counts = mine.reduce((acc, r) => mergeCounts(acc, r.counts), emptyCounts());
    out.push({
      area,
      targets: mine.map((r) => r.target),
      counts,
      score: scoreOf(counts),
      coveredScore: coveredScoreOf(counts),
    });
  }
  return out;
}

const pct = (x: number | null) => (x === null ? 'n/a' : `${x.toFixed(1)}%`);
const cell = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const errors = (c: Counts) => c.compileError + c.runtimeError;

export function renderSummaryMd(
  rows: TargetSummary[],
  ranked: RankedSurvivor[],
  o: { generatedAt: string; gitSha: string; topN?: number },
): string {
  const lines = [
    '# t14 mutation testing: summary',
    '',
    `Generated ${o.generatedAt} on commit ${o.gitSha}. Score = (killed + timeout) / (killed + timeout + survived + no coverage). Covered score leaves out mutants no test reaches.`,
    '',
    '## Score per package (target)',
    '',
    '| Target | Area | Package | Mutants | Killed | Timeout | Survived | No coverage | Errors | Score | Covered score | Floor | Run |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const c = r.counts;
    lines.push(
      `| ${r.target} | ${r.area} | ${r.packageDir} | ${c.valid} | ${c.killed} | ${c.timeout} | ${c.survived} | ${c.noCoverage} | ${errors(c)} | ${pct(r.score)} | ${pct(r.coveredScore)} | ${r.minScore} | ${r.status}${r.note ? ` (${cell(r.note)})` : ''}, ${r.durationSec}s |`,
    );
  }
  lines.push(
    '',
    '## Score per area',
    '',
    '| Area | Targets | Mutants | Detected | Survived | No coverage | Score | Covered score |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const a of areaSummaries(rows)) {
    const c = a.counts;
    lines.push(
      `| ${a.area} | ${a.targets.join(', ')} | ${c.valid} | ${c.detected} | ${c.survived} | ${c.noCoverage} | ${pct(a.score)} | ${pct(a.coveredScore)} |`,
    );
  }
  const tiers = { high: 0, medium: 0, low: 0 };
  for (const r of ranked) tiers[r.tier]++;
  lines.push(
    '',
    `## Undetected mutants by tier`,
    '',
    `high ${tiers.high}, medium ${tiers.medium}, low ${tiers.low} (survivors.csv has every row).`,
    '',
  );
  const top = ranked.filter((r) => r.tier === 'high').slice(0, o.topN ?? 60);
  if (top.length > 0) {
    lines.push(
      `### Top ${top.length} high-tier`,
      '',
      '| # | Target | File:line | Status | Mutator | Original → replacement | Why |',
      '|---|---|---|---|---|---|---|',
    );
    top.forEach((r, i) => {
      const orig = r.original.replace(/\s+/g, ' ').slice(0, 60);
      const repl = r.replacement.replace(/\s+/g, ' ').slice(0, 60);
      lines.push(
        `| ${i + 1} | ${r.target} | ${r.file}:${r.line} | ${r.status} | ${r.mutator} | \`${cell(orig)}\` → \`${cell(repl)}\` | ${cell(r.why)} |`,
      );
    });
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
