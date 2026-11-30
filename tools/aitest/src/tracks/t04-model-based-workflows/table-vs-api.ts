/**
 * Table-vs-API report: for every machine pair, the model's expectation (from
 * the code table and manual), what the API did, and the places where the
 * code, the API and the manual disagree. Writes transitions.csv (one row per
 * fired pair) and table-vs-api.md.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { csvCell } from '../../foundation/index.js';

import type { PairLog } from './exhaustive.js';
import { coverageTable, type AnyMachine } from './model.js';

/** Known disagreements between the code table and the manual, found while building the models. */
export interface SourceNote {
  machine: string;
  transition: string;
  states: string[];
  code: string;
  manual: string;
  /** What the model asserts and why. */
  model: string;
}

export const SOURCE_NOTES: readonly SourceNote[] = [
  {
    machine: 'admission-offer',
    transition: 'accept',
    states: ['draft'],
    code: 'pipeline-service.ts acceptOffer refuses a draft offer (409, PRC-M327: only a sent offer can be accepted)',
    manual:
      'Admissions > Application: "Accept: Accepts a draft or sent offer and enrols the student"',
    model:
      'code (refuse): accepting an offer that was never sent is unsafe; the manual is out of date',
  },
  {
    machine: 'admission-application',
    transition: 'draft-offer',
    states: ['rejected'],
    code: 'pipeline-service.ts createOffer checks placement and seats but not the application status',
    manual: 'Admissions: "Approved and Rejected are final"',
    model: 'manual (refuse): an offer on a rejected application would enrol a rejected applicant',
  },
  {
    machine: 'examination',
    transition: 'certificates',
    states: ['COMPLETED'],
    code: 'document-generation-service.ts allows result certificates once the exam is COMPLETED (published or not)',
    manual:
      'Examinations > Documents: "Certificates: generates result certificates; after results are published"',
    model: 'manual (refuse until published)',
  },
  {
    machine: 'transfer-certificate',
    transition: 'issue-tc',
    states: ['enrolled', 'tc-issued'],
    code: 'lifecycle-certificate-service.ts issue has no enrolment or duplicate check',
    manual: 'no rule (the manual does not describe lifecycle certificates)',
    model: 'domain rule (refuse): a TC is issued on leaving, one valid TC at a time',
  },
  {
    machine: 'grade-entry',
    transition: 'lock / publish',
    states: ['LOCKED', 'PUBLISHED'],
    code: 'grade-workflow.ts TRANSITIONS lists LOCKED in lock.from and PUBLISHED in publish.from',
    manual: 'no rule',
    model: 'noop (an idempotent replay is accepted when the state does not change)',
  },
  {
    machine: 'hostel-bed',
    transition: 'vacate',
    states: ['occupied'],
    code: 'no vacate or end-assignment route (GET/POST /hostel/assignments only)',
    manual: 'no vacate task (Hostel > Assign a student to a bed only)',
    model: 'untested: the brief asks for allocate/vacate; vacate cannot be fired (PRC-M277)',
  },
  {
    machine: 'promotion',
    transition: 'promote',
    states: ['enrolled'],
    code: 'calendar-service.ts rollover adds a target-period row and leaves the source-period row ENROLLED',
    manual: 'Academic periods: "promotes enrolled students one grade up"',
    model:
      'promoted = ENROLLED in the target period at the next grade; the source row is not asserted',
  },
];

export function transitionsCsv(log: readonly PairLog[], machines: readonly AnyMachine[]): string {
  const sourceOf = (machine: string, transition: string) =>
    machines
      .find((m) => m.id === machine)
      ?.transitions.find((t) => t.name === transition.split(' as ')[0])?.source ?? '';
  const header = 'case,machine,state,transition,expectation,expected,status,after,ok,source,detail';
  const rows = log.map((l) =>
    [
      l.caseId,
      l.machine,
      l.state,
      l.transition,
      l.expectation,
      l.expected,
      String(l.status),
      l.after,
      l.ok ? 'pass' : 'fail',
      sourceOf(l.machine, l.transition),
      l.detail,
    ]
      .map((v) => csvCell(v))
      .join(','),
  );
  return `${[header, ...rows].join('\n')}\n`;
}

const cell = (v: string) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function tableVsApiMd(
  machines: readonly AnyMachine[],
  log: readonly PairLog[],
  outcome: (caseId: string) => string,
): string {
  const lines = ['# t04 workflow models: code table vs API vs manual', ''];
  lines.push('## Disagreements between the API and the model', '');
  const bad = log.filter((l) => !l.ok);
  if (bad.length === 0) lines.push('None: every fired pair matched the model.', '');
  else {
    lines.push(
      '| Case | Outcome | Expectation | Status | Read after | Detail |',
      '|---|---|---|---|---|---|',
    );
    for (const l of bad)
      lines.push(
        `| ${l.caseId} | ${outcome(l.caseId)} | ${l.expectation} → ${l.expected} | ${l.status} | ${l.after} | ${cell(l.detail.slice(0, 300))} |`,
      );
    lines.push('');
  }
  lines.push('## Code table vs manual', '');
  lines.push(
    '| Machine | Transition | From | Code | Manual | Model asserts | API |',
    '|---|---|---|---|---|---|---|',
  );
  for (const n of SOURCE_NOTES) {
    const api = n.states
      .map((s) => {
        const hit = log.find(
          (l) =>
            l.machine === n.machine &&
            l.state === s &&
            n.transition.split(' / ').includes(l.transition),
        );
        return hit
          ? `${s}: ${hit.status} → ${hit.after} (${outcome(hit.caseId)})`
          : `${s}: not fired`;
      })
      .join('; ');
    lines.push(
      `| ${n.machine} | ${n.transition} | ${n.states.join(', ')} | ${cell(n.code)} | ${cell(n.manual)} | ${cell(n.model)} | ${cell(api)} |`,
    );
  }
  lines.push('');
  lines.push('## Refusal status codes by machine', '');
  lines.push('| Machine | Refusal statuses seen (count) |', '|---|---|');
  for (const m of machines) {
    const counts = new Map<string, number>();
    for (const l of log)
      if (l.machine === m.id && l.expectation === 'refuse' && l.status !== '')
        counts.set(String(l.status), (counts.get(String(l.status)) ?? 0) + 1);
    lines.push(`| ${m.id} | ${[...counts].map(([s, n]) => `${s}×${n}`).join(' ') || '-'} |`);
  }
  lines.push('');
  lines.push('## Untested transitions (no API)', '');
  for (const m of machines)
    for (const u of m.untested ?? [])
      lines.push(`- ${m.id} \`${u.name}\`: ${u.reason}${u.prcMatch ? ` (${u.prcMatch})` : ''}`);
  lines.push('');
  lines.push(
    '## Coverage tables (→target allowed, ✗ forbidden, noop replay; then the case outcome)',
    '',
  );
  for (const m of machines) {
    lines.push(`### ${m.id}: ${m.title}`, '', coverageTable(m, outcome), '');
  }
  return `${lines.join('\n')}\n`;
}

export function writeReports(
  outDir: string,
  machines: readonly AnyMachine[],
  log: readonly PairLog[],
  outcome: (caseId: string) => string,
): void {
  writeFileSync(join(outDir, 'transitions.csv'), transitionsCsv(log, machines));
  writeFileSync(join(outDir, 'table-vs-api.md'), tableVsApiMd(machines, log, outcome));
}
