/**
 * Persona UAT reports (t12 plan item 4):
 *  - doc-drift.csv: one row per step where the manual and the app disagree
 *    (`manual_ref,persona,task,step,manual_text,observed,suggested_text`), the
 *    list a manual revision works from;
 *  - doc-drift.md: the same list, readable, grouped by manual chapter;
 *  - personas.md: per persona, tasks passed / passed with drift / failed /
 *    blocked, and the steps per class;
 *  - fail-app.csv: steps where the app itself failed (finding candidates).
 * Doc drift is listed, not filed as defects.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { csvCell } from '../../foundation/index.js';

import type { StepClass, TaskClass } from './classify.js';

export interface StepRecord {
  persona: string;
  task: string;
  manualRef: string;
  n: number;
  manualText: string;
  action: string;
  cls: StepClass;
  reason: string;
  observed?: string;
  suggested?: string;
  screenshot?: string;
  ms: number;
}

export interface TaskRecord {
  persona: string;
  task: string;
  manualRef: string;
  goal: string;
  cls: TaskClass;
  reason: string;
  steps: StepRecord[];
}

export const DRIFT_HEADER = 'manual_ref,persona,task,step,manual_text,observed,suggested_text';

export interface DriftRow {
  manualRef: string;
  persona: string;
  task: string;
  step: number;
  manualText: string;
  observed: string;
  suggested: string;
  kind: 'drift' | 'confusing';
}

export function driftRows(tasks: readonly TaskRecord[]): DriftRow[] {
  const rows: DriftRow[] = [];
  for (const t of tasks) {
    for (const s of t.steps) {
      if (s.cls !== 'drift' && s.cls !== 'confusing') continue;
      rows.push({
        manualRef: s.manualRef,
        persona: s.persona,
        task: s.task,
        step: s.n,
        manualText: s.manualText,
        observed: s.observed ?? s.reason,
        suggested: s.suggested ?? '',
        kind: s.cls,
      });
    }
  }
  return rows.sort(
    (a, b) =>
      a.manualRef.localeCompare(b.manualRef, 'en', { numeric: true }) ||
      a.persona.localeCompare(b.persona) ||
      a.task.localeCompare(b.task) ||
      a.step - b.step,
  );
}

export function driftCsv(rows: readonly DriftRow[]): string {
  const lines = [DRIFT_HEADER];
  for (const r of rows) {
    lines.push(
      [
        r.manualRef,
        r.persona,
        r.task,
        String(r.step),
        r.manualText,
        `${r.kind === 'confusing' ? '[confusing] ' : ''}${r.observed}`,
        r.suggested,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

const md = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function driftMd(
  rows: readonly DriftRow[],
  meta: { manual: string; sha256: string },
): string {
  const out = [
    '# Doc drift: manual vs app (t12 persona UAT)',
    '',
    `Manual: \`${meta.manual}\` (sha256 \`${meta.sha256}\`). ${rows.length} rows: ${rows.filter((r) => r.kind === 'drift').length} drift, ${rows.filter((r) => r.kind === 'confusing').length} confusing.`,
    '',
    '| # | Manual section | Persona / task / step | Manual says | App shows | Suggested manual text |',
    '|---|---|---|---|---|---|',
  ];
  rows.forEach((r, i) => {
    out.push(
      `| ${i + 1} | ${md(r.manualRef)} | ${r.persona} / ${r.task} / ${r.step} | ${md(r.manualText)} | ${r.kind === 'confusing' ? '(confusing) ' : ''}${md(r.observed)} | ${md(r.suggested)} |`,
    );
  });
  return `${out.join('\n')}\n`;
}

const STEP_CLASSES: StepClass[] = ['pass', 'drift', 'confusing', 'fail-app', 'blocked'];
const TASK_CLASSES: TaskClass[] = ['passed', 'passed-with-drift', 'failed', 'blocked'];

export interface PersonaCounts {
  persona: string;
  tasks: Record<TaskClass, number> & { total: number };
  steps: Record<StepClass, number> & { total: number };
}

export function personaCounts(tasks: readonly TaskRecord[]): PersonaCounts[] {
  const by = new Map<string, PersonaCounts>();
  for (const t of tasks) {
    let c = by.get(t.persona);
    if (!c) {
      c = {
        persona: t.persona,
        tasks: { total: 0, passed: 0, 'passed-with-drift': 0, failed: 0, blocked: 0 },
        steps: { total: 0, pass: 0, drift: 0, confusing: 0, 'fail-app': 0, blocked: 0 },
      };
      by.set(t.persona, c);
    }
    c.tasks.total++;
    c.tasks[t.cls]++;
    for (const s of t.steps) {
      c.steps.total++;
      c.steps[s.cls]++;
    }
  }
  return [...by.values()];
}

export function personasMd(tasks: readonly TaskRecord[]): string {
  const counts = personaCounts(tasks);
  const out = [
    '# Persona UAT: tasks and steps per persona',
    '',
    `| Persona | Tasks | ${TASK_CLASSES.join(' | ')} | Steps | ${STEP_CLASSES.join(' | ')} |`,
    `|---|---|${TASK_CLASSES.map(() => '---').join('|')}|---|${STEP_CLASSES.map(() => '---').join('|')}|`,
  ];
  const total = (f: (c: PersonaCounts) => number) => counts.reduce((n, c) => n + f(c), 0);
  for (const c of counts) {
    out.push(
      `| ${c.persona} | ${c.tasks.total} | ${TASK_CLASSES.map((k) => c.tasks[k]).join(' | ')} | ${c.steps.total} | ${STEP_CLASSES.map((k) => c.steps[k]).join(' | ')} |`,
    );
  }
  out.push(
    `| **all** | ${total((c) => c.tasks.total)} | ${TASK_CLASSES.map((k) => total((c) => c.tasks[k])).join(' | ')} | ${total((c) => c.steps.total)} | ${STEP_CLASSES.map((k) => total((c) => c.steps[k])).join(' | ')} |`,
    '',
    '## Tasks',
    '',
    '| Persona | Task | Manual section | Result | Reason |',
    '|---|---|---|---|---|',
  );
  for (const t of tasks) {
    out.push(`| ${t.persona} | ${t.task} | ${md(t.manualRef)} | ${t.cls} | ${md(t.reason)} |`);
  }
  out.push(
    '',
    '## Steps not passing',
    '',
    '| Case | Class | Manual says | Reason | Screenshot |',
    '|---|---|---|---|---|',
  );
  for (const t of tasks) {
    for (const s of t.steps.filter((x) => x.cls !== 'pass')) {
      out.push(
        `| persona:${s.persona}:${s.task}:${s.n} | ${s.cls} | ${md(s.manualText)} | ${md(s.reason)} | ${s.screenshot ?? ''} |`,
      );
    }
  }
  return `${out.join('\n')}\n`;
}

export function failAppCsv(tasks: readonly TaskRecord[]): string {
  const lines = ['case_id,manual_ref,manual_text,reason,screenshot'];
  for (const t of tasks) {
    for (const s of t.steps.filter((x) => x.cls === 'fail-app')) {
      lines.push(
        [
          `persona:${s.persona}:${s.task}:${s.n}`,
          s.manualRef,
          s.manualText,
          s.reason,
          s.screenshot ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export function writeReports(
  outDir: string,
  tasks: readonly TaskRecord[],
  meta: { manual: string; sha256: string },
): { driftRows: number } {
  mkdirSync(outDir, { recursive: true });
  const rows = driftRows(tasks);
  writeFileSync(join(outDir, 'doc-drift.csv'), driftCsv(rows));
  writeFileSync(join(outDir, 'doc-drift.md'), driftMd(rows, meta));
  writeFileSync(join(outDir, 'personas.md'), personasMd(tasks));
  writeFileSync(join(outDir, 'fail-app.csv'), failAppCsv(tasks));
  writeFileSync(join(outDir, 'tasks.json'), `${JSON.stringify(tasks, null, 2)}\n`);
  return { driftRows: rows.length };
}
