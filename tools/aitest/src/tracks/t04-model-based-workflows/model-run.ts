/**
 * Model-run phase: fast-check `asyncModelRun` per machine. Each run creates a
 * fresh entity and fires a random sequence of transitions, allowed and
 * forbidden from the model's current state; every step is judged like the
 * exhaustive phase. A failing sequence is shrunk to the shortest path that
 * still fails and written to model-runs/<machine>.json.
 *
 * Pairs that are already pending a fix (pending-fixes.json) or that failed
 * in this run's exhaustive phase are skipped by `check`, so the model run
 * reports defects that only appear after a sequence (for example approvals
 * that survive a send-back).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import fc from 'fast-check';

import type { WfEnv } from './env.js';
import {
  caseIdFor,
  seqCaseIdFor,
  type AnyMachine,
  type AnyTransition,
  type Sequence,
} from './model.js';
import { step } from './runner.js';

interface ModelState {
  state: string;
  history: string[];
}
interface RealState {
  entity: unknown;
  trace: string[];
}

export function numRuns(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AITEST_NUM_RUNS ?? 50);
  return Number.isInteger(n) && n > 0 ? n : 50;
}

export function maxCommands(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AITEST_T04_MAX_COMMANDS ?? 8);
  return Number.isInteger(n) && n > 0 ? n : 8;
}

export class TransitionCommand implements fc.AsyncCommand<ModelState, RealState> {
  constructor(
    private readonly env: WfEnv,
    private readonly m: AnyMachine,
    private readonly t: AnyTransition,
    private readonly skip: ReadonlySet<string>,
    private readonly avoid: ReadonlyArray<NonNullable<Sequence['avoid']>>,
  ) {}

  check(model: Readonly<ModelState>): boolean {
    if (this.skip.has(caseIdFor(this.m.id, model.state, this.t.name))) return false;
    return !this.avoid.some((f) => f(model.history, this.t.name));
  }

  async run(model: ModelState, real: RealState): Promise<void> {
    const r = await step(this.env, this.m, real.entity, model.state, this.t.name);
    real.trace.push(
      `${model.state} -${this.t.name}(${r.observation.status})-> ${r.observation.after}`,
    );
    if (!r.ok) throw new Error(`${this.t.name} from ${model.state}: ${r.detail}`);
    model.state = r.modelState;
    model.history.push(this.t.name);
  }

  toString(): string {
    return this.t.name;
  }
}

export interface ModelRunOutcome {
  ok: boolean;
  runs: number;
  steps: number;
  seed: number;
  detail: string;
  counterexample?: string[];
}

export async function runModel(
  env: WfEnv,
  m: AnyMachine,
  skip: ReadonlySet<string>,
  outDir: string,
): Promise<ModelRunOutcome> {
  const seed = Number(process.env.AITEST_T04_SEED ?? Date.now() % 2 ** 31);
  let steps = 0;
  let runs = 0;
  // Shrinking only moves to candidates that still fail, so the last failing
  // run's trace is the final (minimal) counterexample.
  let failingTrace: string[] = [];
  // Sequences pending a fix steer the model run away from the known defect.
  const avoid = (m.sequences ?? [])
    .filter((q) => q.avoid && skip.has(seqCaseIdFor(m.id, q.name)))
    .map((q) => q.avoid!);
  const commands = m.transitions.map((t) =>
    fc.constant(new TransitionCommand(env, m, t, skip, avoid)),
  );
  const property = fc.asyncProperty(
    fc.commands(commands, { maxCommands: maxCommands() }),
    async (cmds) => {
      runs++;
      const real: RealState = { entity: await m.create(env), trace: [] };
      try {
        await fc.asyncModelRun(() => ({ model: { state: m.initial, history: [] }, real }), cmds);
      } catch (err) {
        failingTrace = real.trace;
        throw err;
      } finally {
        steps += real.trace.length;
      }
    },
  );
  const details = await fc.check(property, { numRuns: numRuns(), seed, endOnFailure: false });
  const outcome: ModelRunOutcome = details.failed
    ? {
        ok: false,
        runs,
        steps,
        seed,
        detail:
          `counterexample after ${details.numShrinks} shrinks: ${String(details.counterexample?.[0] ?? '')} | ${
            details.errorInstance instanceof Error
              ? details.errorInstance.message
              : String(details.errorInstance)
          }`.slice(0, 1500),
        counterexample: failingTrace,
      }
    : {
        ok: true,
        runs,
        steps,
        seed,
        detail: `${details.numRuns} runs, ${steps} transitions fired, ${details.numSkips} skipped command sets (seed ${seed})`,
      };
  const dir = join(outDir, 'model-runs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${m.id}.json`),
    `${JSON.stringify({ machine: m.id, ...outcome }, null, 2)}\n`,
  );
  return outcome;
}
