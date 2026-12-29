/**
 * t12 AI persona UAT (node runner, started by `aitest run t12-persona-uat`).
 *
 * Each persona signs in through the real sign-in form (Keycloak-backed
 * gateway) and works through its manual tasks in Chromium, one persona after
 * the other in PERSONA_ORDER. Outputs in AITEST_OUT_DIR: results.json/md (one
 * case per task and per step), doc-drift.csv/md, personas.md, fail-app.csv,
 * tasks.json and screens/.
 *
 * This is a node script driving the Playwright library rather than a
 * Playwright test file: Playwright's test loader treats the workspace TS
 * package @proctira/auth (imported by the foundation) as CommonJS and cannot
 * load it, while tsx can.
 *
 * Findings never throw: every step is classified and recorded, and
 * `aitest run` fails the job only on `fail` cases in results.json
 * (pending-fix cases do not). The process exits 1 only when it could not run.
 *
 * AITEST_T12_PERSONAS=teacher,bursar limits the run to some personas.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

import {
  loadPendingFixes,
  loadStackContext,
  ResultsRecorder,
  TENANTS,
} from '../../foundation/index.js';

import { recordAs } from './classify.js';
import { writeReports, type TaskRecord } from './drift-report.js';
import { loadManualIndex } from './extract-manual.js';
import { loadPersonas } from './personas.js';
import { MESSAGE_LOG_JS, runTask, type RunEnv } from './runner.js';
import {
  bindNurseToStaff,
  bindTeacherToStaff,
  gatewaySession,
  linkPortalUsers,
  passwordFor,
  registerSsoCallback,
  releasePersonaBeds,
  usernameFor,
} from './setup.js';

const UNIT = 't12-persona-uat';

async function main(): Promise<void> {
  const ctx = loadStackContext();
  const index = loadManualIndex();
  const only = (process.env['AITEST_T12_PERSONAS'] ?? '').split(',').filter(Boolean);
  const personas = loadPersonas(index, { only });
  const runId = randomBytes(3).toString('hex');
  const passed = new Set<string>();
  const tasks: TaskRecord[] = [];
  const slow: Array<{ url: string; label: string; ms: number }> = [];
  const pending = loadPendingFixes(dirname(fileURLToPath(import.meta.url)));

  let teacherError: string | undefined;
  try {
    if ((await bindTeacherToStaff(ctx)) !== 1) teacherError = 'teacher staff record not found';
  } catch (err) {
    teacherError = `teacher staff link failed: ${(err as Error).message}`;
  }
  if (teacherError) process.stdout.write(`[t12] ${teacherError}\n`);
  try {
    if ((await bindNurseToStaff(ctx)) !== 1)
      process.stdout.write('[t12] nurse staff link not made\n');
  } catch (err) {
    process.stdout.write(`[t12] nurse staff link failed: ${(err as Error).message}\n`);
  }
  try {
    await registerSsoCallback(ctx);
  } catch (err) {
    process.stdout.write(`[t12] SSO callback registration failed: ${(err as Error).message}\n`);
  }
  let setupError: string | undefined;
  try {
    const links = await linkPortalUsers(ctx);
    if (links.parentLinks < 1 || links.studentBindings < 1) {
      setupError = `portal links missing (parent links ${links.parentLinks}, student bindings ${links.studentBindings})`;
    }
  } catch (err) {
    setupError = `portal link setup failed: ${(err as Error).message}`;
  }

  const warden = personas.find((p) => p.persona === 'warden');
  if (warden) {
    // E4R3-N2: a reused stack still holds the bed an earlier run's assign-bed gave the student.
    try {
      const gateway = ctx.state.urls.gateways[0];
      if (!gateway) throw new Error('the stack has no gateway');
      const session = await gatewaySession(
        gateway,
        TENANTS.S.id,
        usernameFor(warden.user),
        passwordFor(ctx, warden.user),
      );
      const vacated = await releasePersonaBeds(session);
      process.stdout.write(`[t12] warden: vacated ${vacated.length} earlier persona bed(s)\n`);
    } catch (err) {
      process.stdout.write(`[t12] warden bed release failed: ${(err as Error).message}\n`);
    }
  }

  const browser = await chromium.launch();
  try {
    for (const persona of personas) {
      const started = Date.now();
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      context.setDefaultTimeout(15_000);
      await context.addInitScript(MESSAGE_LOG_JS);
      const page = await context.newPage();
      const env: RunEnv = {
        baseUrl: (app) => ctx.webUrl(app),
        username: usernameFor(persona.user),
        password: passwordFor(ctx, persona.user),
        runId,
        screensDir: join(ctx.outDir, 'screens'),
        passed,
        vars: new Map(),
        pending,
        slow,
      };
      try {
        for (const task of persona.tasks) {
          if (setupError && (persona.persona === 'parent' || persona.persona === 'student')) {
            tasks.push({
              persona: persona.persona,
              task: task.id,
              manualRef: task.manualRef,
              goal: task.goal,
              cls: 'blocked',
              reason: setupError,
              steps: [],
            });
            continue;
          }
          const t = await runTask(page, env, persona, task);
          tasks.push(t);
          process.stdout.write(
            `[t12] ${persona.persona}:${task.id} ${t.cls}${t.reason ? ` (${t.reason.slice(0, 160)})` : ''}\n`,
          );
        }
      } finally {
        await context.close();
      }
      process.stdout.write(
        `[t12] persona ${persona.persona} done in ${Math.round((Date.now() - started) / 1000)} s\n`,
      );
    }
  } finally {
    await browser.close();
  }

  const rec = new ResultsRecorder(ctx.outDir, UNIT);
  for (const t of tasks) {
    const as = recordAs(t.cls);
    rec.record(`persona:${t.persona}:${t.task}`, as, {
      ...(as === 'skip' ? { reason: t.reason || 'blocked' } : {}),
      detail: `${t.cls}${t.reason ? `: ${t.reason}` : ''}`.slice(0, 400),
    });
    for (const s of t.steps) {
      const sa = recordAs(s.cls);
      rec.record(`persona:${s.persona}:${s.task}:${s.n}`, sa, {
        ...(sa === 'skip' ? { reason: s.reason || 'blocked' } : {}),
        detail: `${s.cls}${s.reason ? `: ${s.reason}` : ''}`.slice(0, 400),
      });
    }
  }
  const totalTasks = personas.reduce((n, p) => n + p.tasks.length, 0);
  const done = tasks.filter((t) => t.cls === 'passed' || t.cls === 'passed-with-drift').length;
  rec.coverage('persona tasks completed (passed or passed with drift)', done, totalTasks);
  rec.coverage('personas run', new Set(tasks.map((t) => t.persona)).size, personas.length);
  rec.write();
  const { driftRows } = writeReports(ctx.outDir, tasks, {
    manual: index.manual.path,
    sha256: index.manual.sha256,
  });
  writeFileSync(join(ctx.outDir, 'slow-saves.json'), `${JSON.stringify(slow, null, 2)}\n`);
  const s = rec.summary().counts;
  process.stdout.write(
    `[t12] cases run ${s.run}, pass ${s.pass}, fail ${s.fail}, skip ${s.skip}, pending-fix ${s['pending-fix']}; doc-drift rows ${driftRows}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`[t12] ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
