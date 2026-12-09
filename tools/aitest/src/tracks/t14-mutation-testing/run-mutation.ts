/**
 * t14 mutation testing entry (node suite, profile none).
 *
 * For each selected target (AITEST_T14_TARGETS, default all): server guard,
 * write the Stryker config into AITEST_OUT_DIR/<target>/, run Stryker with the
 * package dir as cwd, parse mutation.json. Writes results.json/.md (cases
 * `t14:<target>:run` and `t14:<target>:score` against the targets.json floor),
 * mutation-summary.json/.md and survivors.csv into AITEST_OUT_DIR.
 *
 * Env: AITEST_OUT_DIR, AITEST_T14_TARGETS, AITEST_STRYKER_CONCURRENCY (3),
 * AITEST_T14_TARGET_TIMEOUT_MIN (150), AITEST_T14_TOTAL_BUDGET_MIN (240; the whole run,
 * kept below suite.json timeoutMinutes), AITEST_T14_INCREMENTAL (1; 0 = full rerun),
 * AITEST_T14_BASELINE (1 = leave the t14 *.mutation.test.ts killer tests out of the sandbox,
 * to measure the score without them).
 *
 * Lifecycle: Stryker runs in its own process group. This process kills that group and
 * removes the sandbox on a per-target timeout, on SIGTERM/SIGINT/SIGHUP and on exit, and
 * rewrites every output file after each target, so a run cut short keeps what it measured.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gitSha, repoRootFromHere, ResultsRecorder, serverGuard } from '../../foundation/index.js';

import { readReport, type TargetReport } from './mutation-report.js';
import {
  KILLER_TEST_GLOB,
  sandboxDirName,
  strykerBin,
  strykerEnv,
  vitestRunnerPluginPath,
  writeStrykerConfig,
} from './stryker-config.js';
import { renderSummaryMd, areaSummaries, type TargetSummary } from './summary.js';
import {
  budgetedTimeoutMs,
  loadTargets,
  missingFiles,
  selectTargets,
  type MutationTarget,
} from './targets.js';
import { rankAll, writeSurvivorsCsv } from './triage-survivors.js';

const UNIT = 't14-mutation-testing';

/** The Stryker run in progress, so a signal or exit can stop its group and remove its sandbox. */
let active: { pid: number; sandbox: string } | null = null;

function stopActive(): void {
  if (!active) return;
  try {
    process.kill(-active.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  rmSync(active.sandbox, { recursive: true, force: true });
  active = null;
}

function runStryker(
  configFile: string,
  cwd: string,
  logFile: string,
  repoRoot: string,
  timeoutMs: number,
  sandbox: string,
): Promise<{ code: number; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const log = createWriteStream(logFile);
    // Own process group so a timeout also stops Stryker's test-runner children.
    const child = spawn(process.execPath, [strykerBin(repoRoot), 'run', configFile], {
      cwd,
      env: strykerEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    if (child.pid) active = { pid: child.pid, sandbox };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-(child.pid as number), 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    const tee = (chunk: Buffer) => {
      log.write(chunk);
      process.stderr.write(chunk);
    };
    child.stdout.on('data', tee);
    child.stderr.on('data', tee);
    child.on('error', (e) => {
      clearTimeout(timer);
      active = null;
      log.end();
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      active = null;
      log.end();
      resolve({ code: code ?? 1, timedOut });
    });
  });
}

async function runTarget(
  t: MutationTarget,
  o: {
    repoRoot: string;
    outDir: string;
    concurrency: number;
    timeoutMs: number;
    incremental: boolean;
    baseline: boolean;
  },
): Promise<{ summary: TargetSummary; report?: TargetReport }> {
  const targetOut = join(o.outDir, t.id);
  mkdirSync(targetOut, { recursive: true });
  const base: Omit<TargetSummary, 'status' | 'counts' | 'score' | 'coveredScore' | 'durationSec'> =
    {
      target: t.id,
      area: t.area,
      packageDir: t.packageDir,
      mutate: t.mutate,
      minScore: t.minScore,
    };
  const failed = (note: string, durationSec = 0): { summary: TargetSummary } => ({
    summary: {
      ...base,
      status: 'failed',
      note,
      durationSec,
      counts: {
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
      },
      score: null,
      coveredScore: null,
    },
  });
  const missing = missingFiles(t, o.repoRoot);
  if (missing.length > 0) return failed(`missing source files: ${missing.join(', ')}`);
  await serverGuard(`t14 mutation ${t.id}`);
  const cfg = writeStrykerConfig(t, {
    repoRoot: o.repoRoot,
    targetOutDir: targetOut,
    concurrency: o.concurrency,
    vitestRunnerPlugin: vitestRunnerPluginPath(o.repoRoot),
    incremental: o.incremental,
    ...(o.baseline ? { ignorePatterns: [KILLER_TEST_GLOB] } : {}),
  });
  const reportFile = join(targetOut, 'mutation.json');
  rmSync(reportFile, { force: true });
  const cwd = join(o.repoRoot, t.packageDir);
  const sandbox = join(cwd, sandboxDirName(t));
  const started = Date.now();
  const r = await runStryker(
    cfg,
    cwd,
    join(targetOut, 'stryker.log'),
    o.repoRoot,
    o.timeoutMs,
    sandbox,
  );
  const durationSec = Math.round((Date.now() - started) / 1000);
  // A killed run leaves its sandbox behind; Stryker removes it on a normal exit.
  if (r.timedOut) rmSync(sandbox, { recursive: true, force: true });
  if (r.timedOut)
    return failed(`timed out after ${Math.round(o.timeoutMs / 60_000)} min`, durationSec);
  if (r.code !== 0 || !existsSync(reportFile))
    return failed(
      `stryker exit ${r.code}${existsSync(reportFile) ? '' : ', no mutation.json'}`,
      durationSec,
    );
  const report = readReport(reportFile);
  return {
    summary: {
      ...base,
      status: 'ok',
      durationSec,
      counts: report.counts,
      score: report.score,
      coveredScore: report.coveredScore,
    },
    report,
  };
}

async function main(): Promise<void> {
  const repoRoot = repoRootFromHere();
  const outDir = process.env['AITEST_OUT_DIR'] ?? join(tmpdir(), 'aitest-t14-mutation-testing');
  mkdirSync(outDir, { recursive: true });
  const targets = selectTargets(loadTargets(), process.env['AITEST_T14_TARGETS']);
  const concurrency = Number(process.env['AITEST_STRYKER_CONCURRENCY'] ?? 3);
  const timeoutMs = Number(process.env['AITEST_T14_TARGET_TIMEOUT_MIN'] ?? 150) * 60_000;
  const budgetMin = Number(process.env['AITEST_T14_TOTAL_BUDGET_MIN'] ?? 240);
  const deadline = Date.now() + budgetMin * 60_000;
  const baseline = process.env['AITEST_T14_BASELINE'] === '1';
  // A baseline run must not reuse (or overwrite) the normal run's incremental file.
  const incremental = process.env['AITEST_T14_INCREMENTAL'] !== '0' && !baseline;
  const recorder = new ResultsRecorder(outDir, UNIT);
  const rows: TargetSummary[] = [];
  const groups: Parameters<typeof rankAll>[0] = [];
  const sha = await gitSha(repoRoot);
  const writeOutputs = (): void => {
    const ranked = rankAll(groups);
    const generatedAt = new Date().toISOString();
    writeFileSync(
      join(outDir, 'mutation-summary.json'),
      `${JSON.stringify({ generatedAt, gitSha: sha, targets: rows, areas: areaSummaries(rows) }, null, 2)}\n`,
    );
    writeFileSync(
      join(outDir, 'mutation-summary.md'),
      renderSummaryMd(rows, ranked, { generatedAt, gitSha: sha }),
    );
    writeSurvivorsCsv(join(outDir, 'survivors.csv'), ranked);
    recorder.write();
  };
  process.on('exit', stopActive);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(sig, () => {
      process.stderr.write(`[t14] ${sig}: stopping Stryker and removing its sandbox\n`);
      stopActive();
      process.exit(1);
    });
  }
  for (const t of targets) {
    const left = budgetedTimeoutMs(timeoutMs, deadline, Date.now());
    if (left === 0) {
      recorder.record(`t14:${t.id}:run`, false, {
        detail: `not started: the ${budgetMin}-min total budget (AITEST_T14_TOTAL_BUDGET_MIN) was used up`,
      });
      recorder.record(`t14:${t.id}:score`, 'skip', { reason: 'Stryker run did not start' });
      writeOutputs();
      continue;
    }
    const { summary, report } = await runTarget(t, {
      repoRoot,
      outDir,
      concurrency,
      timeoutMs: left,
      incremental,
      baseline,
    });
    rows.push(summary);
    const c = summary.counts;
    recorder.record(`t14:${t.id}:run`, summary.status === 'ok', {
      detail:
        summary.status === 'ok'
          ? `${c.valid} mutants: ${c.killed} killed, ${c.timeout} timeout, ${c.survived} survived, ${c.noCoverage} no coverage, ${c.compileError + c.runtimeError} errors (${summary.durationSec}s)`
          : (summary.note ?? 'failed'),
    });
    if (summary.status !== 'ok') {
      recorder.record(`t14:${t.id}:score`, 'skip', { reason: 'Stryker run did not complete' });
      writeOutputs();
      continue;
    }
    if (summary.score === null) {
      recorder.record(`t14:${t.id}:score`, 'skip', {
        reason: 'no valid mutants in the mutate set',
      });
    } else {
      recorder.record(`t14:${t.id}:score`, summary.score >= t.minScore, {
        detail: `score ${summary.score}% (covered ${summary.coveredScore ?? 'n/a'}%), floor ${t.minScore}%`,
      });
    }
    recorder.coverage(`${t.id} (${t.area}) detected / valid mutants`, c.detected, c.valid);
    if (report) groups.push({ target: t.id, area: t.area, undetected: report.undetected });
    writeOutputs();
  }
  writeOutputs();
  process.stderr.write(
    `[t14] ${rows.map((r) => `${r.target}=${r.score ?? r.status}`).join(' ')} out=${outDir}\n`,
  );
}

await main();
