import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ApiResponse } from '../../foundation/index.js';
import type { WfEnv } from './env.js';
import { ALL_MACHINES, selectedMachines } from './machines/index.js';
import { gradeStatusOf } from './machines/exams.js';
import {
  allPairs,
  coverageTable,
  expectationFor,
  judge,
  judgeRole,
  shortestPaths,
  targetOf,
  validateMachine,
  type Machine,
} from './model.js';
import { maxCommands, numRuns, runModel, TransitionCommand } from './model-run.js';
import { driveTo, runSequence, step } from './runner.js';
import { SOURCE_NOTES, transitionsCsv } from './table-vs-api.js';

const res = (status: number, json: unknown = {}): ApiResponse => ({
  status,
  headers: {},
  text: JSON.stringify(json),
  json,
  ms: 1,
});

/**
 * In-memory door: closed ⇄ open, lock only when closed. `buggy` lets "open"
 * succeed from locked once the door has been closed after opening, a defect that
 * only a sequence finds.
 */
interface Door {
  state: string;
  closes: number;
}
function doorMachine(buggy = false): Machine<Door, WfEnv> {
  const move = (allowed: string[], to: string) => async (_env: WfEnv, d: Door) => {
    if (
      allowed.includes(d.state) ||
      (buggy && to === 'open' && d.state === 'locked' && d.closes >= 1)
    ) {
      if (to === 'closed') d.closes++;
      d.state = to;
      return res(200);
    }
    return res(409);
  };
  return {
    id: 'door',
    family: 'hostel',
    module: 'test',
    title: 'door',
    states: ['closed', 'open', 'locked'],
    initial: 'closed',
    tables: [],
    create: async () => ({ state: 'closed', closes: 0 }),
    read: async (_env, d) => d.state,
    sequences: [{ name: 'lock-open', path: ['lock', 'open'], why: 'a locked door stays shut' }],
    transitions: [
      {
        name: 'open',
        from: ['closed'],
        to: 'open',
        role: 'r',
        source: 't',
        fire: move(['closed'], 'open'),
      },
      {
        name: 'close',
        from: ['open'],
        to: 'closed',
        role: 'r',
        source: 't',
        fire: move(['open'], 'closed'),
      },
      {
        name: 'lock',
        from: ['closed'],
        to: 'locked',
        noopFrom: ['locked'],
        role: 'r',
        deniedRole: 'x',
        source: 't',
        fire: move(['closed'], 'locked'),
      },
      {
        name: 'unlock',
        from: ['locked'],
        to: 'closed',
        role: 'r',
        source: 't',
        fire: move(['locked'], 'closed'),
      },
    ],
  };
}

const fakeEnv = {
  as: (role: string, name?: string) => ({
    sub: `${role}-${name ?? 'a'}`,
    tenantId: 't',
    roles: [role],
  }),
} as unknown as WfEnv;

describe('workflow machines', () => {
  it.each(ALL_MACHINES.map((m) => [m.id, m] as const))('%s is consistent', (_id, m) => {
    expect(validateMachine(m)).toEqual([]);
  });

  it('cover the five workflow families of the brief', () => {
    expect(new Set(ALL_MACHINES.map((m) => m.family))).toEqual(
      new Set(['admissions', 'leave-approvals', 'exams', 'library', 'hostel']),
    );
    expect(ALL_MACHINES.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        'admission-application',
        'admission-offer',
        'enrolment',
        'promotion',
        'transfer-certificate',
        'staff-leave',
        'examination',
        'library-loan',
        'hostel-bed',
      ]),
    );
  });

  it('have unique ids and every forbidden pair expects the state to stay', () => {
    expect(new Set(ALL_MACHINES.map((m) => m.id)).size).toBe(ALL_MACHINES.length);
    for (const m of ALL_MACHINES)
      for (const p of allPairs(m)) if (p.expectation !== 'allow') expect(p.expected).toBe(p.state);
  });

  it('every source note points at a modelled machine and transition', () => {
    for (const n of SOURCE_NOTES) {
      const m = ALL_MACHINES.find((x) => x.id === n.machine);
      expect(m, n.machine).toBeDefined();
      const names = [
        ...m!.transitions.map((t) => t.name),
        ...(m!.untested ?? []).map((u) => u.name),
      ];
      for (const t of n.transition.split(' / ')) expect(names, `${n.machine}.${t}`).toContain(t);
      for (const s of n.states) expect(m!.states).toContain(s);
    }
  });

  it('selectedMachines filters by AITEST_T04_MACHINES and rejects unknown ids', () => {
    expect(selectedMachines({})).toHaveLength(ALL_MACHINES.length);
    expect(selectedMachines({ AITEST_T04_MACHINES: 'case, gate-pass' }).map((m) => m.id)).toEqual([
      'case',
      'gate-pass',
    ]);
    expect(() => selectedMachines({ AITEST_T04_MACHINES: 'nope' })).toThrow(
      /unknown machines: nope/,
    );
  });

  it('sequence guards fire only after a send-back', () => {
    const m = ALL_MACHINES.find((x) => x.id === 'approval-instance')!;
    const [resubmit, newRound] = m.sequences!;
    expect(resubmit!.avoid!(['submit'], 'submit')).toBe(false);
    expect(resubmit!.avoid!(['submit', 'approve-a', 'send-back'], 'submit')).toBe(true);
    expect(newRound!.avoid!(['submit', 'send-back'], 'submit-other')).toBe(true);
    expect(newRound!.avoid!(['submit', 'send-back'], 'approve-b')).toBe(false);
  });
});

describe('model core', () => {
  const door = doorMachine();

  it('expectations, targets and pairs', () => {
    const lock = door.transitions.find((t) => t.name === 'lock')!;
    expect(expectationFor(lock, 'closed')).toBe('allow');
    expect(expectationFor(lock, 'locked')).toBe('noop');
    expect(expectationFor(lock, 'open')).toBe('refuse');
    expect(targetOf(lock, 'closed')).toBe('locked');
    expect(allPairs(door)).toHaveLength(12);
    expect(
      allPairs(door).find((p) => p.state === 'open' && p.transition === 'close'),
    ).toMatchObject({ expectation: 'allow', expected: 'closed' });
  });

  it('shortest paths and validation errors', () => {
    expect(Object.fromEntries(shortestPaths(door))).toEqual({
      closed: [],
      open: ['open'],
      locked: ['lock'],
    });
    const broken: Machine<Door, WfEnv> = {
      ...door,
      states: ['closed', 'open', 'locked', 'lost'],
      transitions: [...door.transitions, { ...door.transitions[0]!, to: 'nowhere' }],
      sequences: [{ name: 's', path: ['fly'], why: '' }],
    };
    expect(validateMachine(broken)).toEqual(
      expect.arrayContaining([
        'door: duplicate transition open',
        'door.open: unknown target state nowhere',
        'door: state lost is unreachable',
        'door: sequence s uses unknown transition fly',
      ]),
    );
  });

  it('judge: allow, refuse, noop, batch and refusal override', () => {
    const o = (status: number, before: string, after: string, extra = {}) => ({
      status,
      before,
      after,
      ...extra,
    });
    expect(judge('allow', 'open', o(200, 'closed', 'open')).ok).toBe(true);
    expect(judge('allow', 'open', o(409, 'closed', 'closed')).detail).toMatch(
      /expected 2xx, got 409/,
    );
    expect(
      judge('allow', 'open', o(200, 'open', 'open', { effectBefore: '1', effectAfter: '1' }))
        .detail,
    ).toMatch(/no observable effect/);
    expect(judge('refuse', 'open', o(409, 'open', 'open')).ok).toBe(true);
    expect(judge('refuse', 'open', o(500, 'open', 'open')).detail).toMatch(/got 500/);
    expect(judge('refuse', 'open', o(200, 'open', 'closed')).detail).toMatch(
      /got 200; state changed open -> closed/,
    );
    expect(
      judge('refuse', 'open', o(409, 'open', 'open', { changedTables: ['t'] })).detail,
    ).toMatch(/tables changed: t/);
    expect(judge('refuse', 'open', o(404, 'open', 'open')).ok).toBe(false);
    expect(judge('refuse', 'open', o(404, 'open', 'open'), { refusal: [404] }).ok).toBe(true);
    expect(judge('refuse', 'open', o(200, 'open', 'open'), { batch: true }).ok).toBe(true);
    expect(judge('noop', 'open', o(200, 'open', 'open')).ok).toBe(true);
    expect(judge('noop', 'open', o(422, 'open', 'open')).ok).toBe(true);
    expect(judge('noop', 'open', o(200, 'open', 'closed')).ok).toBe(false);
    expect(judgeRole(o(403, 'open', 'open')).ok).toBe(true);
    expect(judgeRole(o(200, 'open', 'closed')).detail).toMatch(
      /expected 403, got 200; state changed/,
    );
  });

  it('coverage table marks allowed targets, forbidden and noop cells', () => {
    const md = coverageTable(door, () => 'pass');
    expect(md).toContain('| state \\ transition | open | close | lock | unlock |');
    expect(md).toContain('| locked | ✗ pass | ✗ pass | noop pass | →closed pass |');
  });

  it('gradeStatusOf prefers explicit status, then published/locked stamps', () => {
    expect(gradeStatusOf(undefined)).toBe('missing');
    expect(gradeStatusOf({ id: 'x', publishedAt: 'p', lockedAt: 'l' })).toBe('PUBLISHED');
    expect(gradeStatusOf({ id: 'x', lockedAt: 'l' })).toBe('LOCKED');
    expect(gradeStatusOf({ id: 'x', metadata: { workflowStatus: 'SUBMITTED' } })).toBe('SUBMITTED');
    expect(gradeStatusOf({ id: 'x' })).toBe('DRAFT');
  });

  it('transitions.csv quotes cells and names the rule source', () => {
    const csv = transitionsCsv(
      [
        {
          machine: 'door',
          caseId: 'wf:door:open:close',
          state: 'open',
          transition: 'close',
          expectation: 'allow',
          expected: 'closed',
          status: 200,
          after: 'closed',
          ok: true,
          detail: 'a, "b"',
        },
      ],
      [door],
    );
    expect(csv.split('\n')[1]).toBe(
      'wf:door:open:close,door,open,close,allow,closed,200,closed,pass,t,"a, ""b"""',
    );
  });
});

describe('runner and model run (in-memory machine)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('step, driveTo and runSequence judge a correct machine', async () => {
    const door = doorMachine();
    const { entity, path } = await driveTo(fakeEnv, door, 'locked');
    expect(path).toEqual(['lock']);
    expect((await step(fakeEnv, door, entity, 'locked', 'open')).ok).toBe(true);
    expect((await step(fakeEnv, door, entity, 'locked', 'lock')).expectation).toBe('noop');
    const seq = await runSequence(fakeEnv, door, ['lock', 'open']);
    expect(seq).toEqual({
      ok: true,
      detail: 'closed -lock(200)-> locked ; locked -open(409)-> locked',
    });
  });

  it('step flags an entity whose state is not what the model holds', async () => {
    const door = doorMachine();
    const d = await door.create(fakeEnv);
    expect((await step(fakeEnv, door, d, 'open', 'close')).detail).toMatch(
      /entity is in closed, model expected open/,
    );
  });

  it('TransitionCommand.check skips pending pairs and avoided sequences', () => {
    const door = doorMachine();
    const open = door.transitions[0]!;
    const cmd = new TransitionCommand(fakeEnv, door, open, new Set(['wf:door:locked:open']), [
      (h, next) => next === 'open' && h.includes('unlock'),
    ]);
    expect(cmd.check({ state: 'closed', history: [] })).toBe(true);
    expect(cmd.check({ state: 'locked', history: [] })).toBe(false);
    expect(cmd.check({ state: 'closed', history: ['lock', 'unlock'] })).toBe(false);
    expect(String(cmd)).toBe('open');
  });

  it('passes on a correct machine and shrinks a sequence-only defect', async () => {
    dir = mkdtempSync(join(tmpdir(), 'aitest-t04-'));
    process.env.AITEST_NUM_RUNS = '300';
    process.env.AITEST_T04_MAX_COMMANDS = '12';
    process.env.AITEST_T04_SEED = '42';
    try {
      const good = await runModel(fakeEnv, doorMachine(), new Set(), dir);
      expect(good.ok).toBe(true);
      expect(good.runs).toBe(300);
      const bad = await runModel(fakeEnv, doorMachine(true), new Set(), dir);
      expect(bad.ok).toBe(false);
      // Minimal failing path: open, close, lock, open.
      expect(bad.counterexample).toEqual([
        'closed -open(200)-> open',
        'open -close(200)-> closed',
        'closed -lock(200)-> locked',
        'locked -open(200)-> open',
      ]);
      const saved = JSON.parse(readFileSync(join(dir, 'model-runs', 'door.json'), 'utf8'));
      expect(saved).toMatchObject({ machine: 'door', ok: false, seed: 42 });
    } finally {
      delete process.env.AITEST_NUM_RUNS;
      delete process.env.AITEST_T04_SEED;
      delete process.env.AITEST_T04_MAX_COMMANDS;
    }
  });

  it('numRuns and maxCommands read their env with safe defaults', () => {
    expect(numRuns({})).toBe(50);
    expect(numRuns({ AITEST_NUM_RUNS: '7' })).toBe(7);
    expect(numRuns({ AITEST_NUM_RUNS: 'x' })).toBe(50);
    expect(maxCommands({})).toBe(8);
    expect(maxCommands({ AITEST_T04_MAX_COMMANDS: '0' })).toBe(8);
  });
});
