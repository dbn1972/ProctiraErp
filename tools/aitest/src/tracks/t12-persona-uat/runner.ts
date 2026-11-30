/**
 * Executes persona scripts in a browser page (used by runner.aitest.spec.ts).
 * Every step is tried the manual's way first; see persona-schema.ts and
 * classify.ts for the classes.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Locator, Page, Response } from '@playwright/test';

import { classifyStep, classifyTask, pageErrors, type StepVerdict } from './classify.js';
import type { StepRecord, TaskRecord } from './drift-report.js';
import type {
  PersonaScript,
  PersonaStep,
  PersonaTask,
  StepAction,
  StepTarget,
} from './persona-schema.js';

export interface RunEnv {
  /** Base URL per app. */
  baseUrl(app: NonNullable<PersonaTask['app']>): string;
  username: string;
  password: string;
  runId: string;
  screensDir: string;
  /** Tasks (`persona:task`) that passed so far, for `requires`. */
  passed: Set<string>;
  vars: Map<string, string>;
  /** Milliseconds a locator waits before the step counts as not found. */
  timeoutMs?: number;
  /**
   * pending-fixes.json (case id -> finding). A step listed there whose control
   * is missing because of a known app defect (for example a list that hides a
   * failed load as empty) is reported fail-app with the finding, not as doc drift.
   */
  pending?: ReadonlyMap<string, string>;
  /** Saves whose busy label stayed on screen over 10 s. */
  slow?: Array<{ url: string; label: string; ms: number }>;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localDateTime(d: Date): string {
  return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Expands the value tokens documented on PersonaStep.value. */
export function expandValue(
  v: string,
  env: Pick<RunEnv, 'runId' | 'vars' | 'username' | 'password'>,
  now = new Date(),
): string {
  return v.replace(/\{\{([a-zA-Z]+)(?::([^}]+))?\}\}/g, (_m, key: string, arg?: string) => {
    switch (key) {
      case 'today':
        return ymd(now);
      case 'todayPlus':
        return ymd(new Date(now.getTime() + Number(arg) * 86_400_000));
      case 'nowLocal':
        return localDateTime(now);
      case 'nowPlusHours':
        return localDateTime(new Date(now.getTime() + Number(arg) * 3_600_000));
      case 'run':
        return env.runId;
      case 'runAlpha':
        // Letters only, for name fields that refuse digits.
        return env.runId.replace(/[0-9a-f]/g, (c) => 'abcdefghijklmnop'[parseInt(c, 16)] ?? 'x');
      case 'username':
        return env.username;
      case 'password':
        return env.password;
      case 'var': {
        const value = env.vars.get(String(arg));
        if (value === undefined) throw new Error(`variable ${String(arg)} was not captured`);
        return value;
      }
      default:
        throw new Error(`unknown value token ${key}`);
    }
  });
}

const CLICKABLE = new Set(['button', 'link']);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Exact names still accept the required-field marker the app adds to a label
 * ("Title*", "Title *"): the manual names the field without it.
 */
export function nameMatcher(name: string, exact: boolean): string | RegExp {
  return exact ? new RegExp(`^\\s*${escapeRe(name)}\\s*\\*?\\s*$`) : name;
}

export function locate(
  page: Page,
  t: StepTarget,
  env?: Pick<RunEnv, 'runId' | 'vars' | 'username' | 'password'>,
): Locator {
  const x = (s: string) => (env ? expandValue(s, env) : s);
  let root: Page | Locator = page;
  if (t.within) {
    root = page.getByRole(t.within.role, t.within.name ? { name: x(t.within.name) } : {}).last();
  }
  const exact = t.exact ?? false;
  let loc: Locator;
  if (t.role && CLICKABLE.has(t.role) && t.name) {
    // A reader cannot tell a button from a link styled as one, and the manual
    // says "select X" for both: any clickable control with the name matches.
    const opt = { name: nameMatcher(x(t.name), exact) };
    loc = root
      .getByRole(t.role, opt)
      .or(root.getByRole(t.role === 'button' ? 'link' : 'button', opt))
      .or(root.getByRole('tab', opt))
      .or(root.getByRole('menuitem', opt));
    if (t.text) loc = loc.filter({ hasText: x(t.text) });
  } else if (t.role) {
    loc = root.getByRole(t.role, t.name ? { name: nameMatcher(x(t.name), exact) } : {});
    if (t.text) loc = loc.filter({ hasText: x(t.text) });
  } else if (t.label) {
    loc = root.getByLabel(nameMatcher(x(t.label), exact));
  } else if (t.placeholder) {
    loc = root.getByPlaceholder(x(t.placeholder), { exact });
  } else {
    loc = root.getByText(x(t.text ?? ''), { exact });
  }
  return t.nth === 'last' ? loc.last() : loc.first();
}

const BUSY_RE =
  /^(Saving|Creating|Submitting|Sending|Loading|Signing in|Processing|Updating|Recording)\b.*(…|\.\.\.)$/;

/**
 * Waits while a button shows a busy label ("Saving…", "Creating…"), as a user
 * waits for the spinner, up to 90 s. Busy time over 10 s is kept in
 * env.slow for the report.
 */
async function waitWhileBusy(page: Page, env: RunEnv): Promise<void> {
  const started = Date.now();
  let label = '';
  while (Date.now() - started < 90_000) {
    const busy = await page
      .getByRole('button')
      .allInnerTexts()
      .then((ts) => ts.map((t) => t.trim()).find((t) => BUSY_RE.test(t)))
      .catch(() => undefined);
    if (!busy) break;
    label = busy;
    await page.waitForTimeout(500);
  }
  const ms = Date.now() - started;
  if (label && ms > 10_000) env.slow?.push({ url: new URL(page.url()).pathname, label, ms });
}

async function settleQuiet(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
}

/**
 * Some lists reload the screen when changed (the gradebook section switch
 * navigates). Choose, let the screen settle, and choose again if the screen
 * came back with another value.
 */
async function chooseAndHold(
  loc: Locator,
  page: Page,
  value: string,
  timeout: number,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await loc.selectOption(value, { timeout });
    await page.waitForTimeout(1_500);
    await settleQuiet(page);
    const now = await loc.inputValue({ timeout }).catch(() => value);
    if (now === value) return;
  }
  throw new Error(`the list did not keep the choice ${value}`);
}

async function selectIn(
  loc: Locator,
  page: Page,
  value: string | undefined,
  first: boolean,
  timeout: number,
  search?: Locator,
): Promise<void> {
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase(), undefined, { timeout });
  if (tag === 'select') {
    if (first || value === undefined) {
      const options = await loc
        .locator('option')
        .evaluateAll((os) =>
          (os as HTMLOptionElement[])
            .filter((o) => o.value !== '' && !o.disabled)
            .map((o) => o.value),
        );
      if (options.length === 0) throw new Error('the list has no options to choose');
      await chooseAndHold(loc, page, options[0] as string, timeout);
      return;
    }
    const want = value.toLowerCase();
    // An exact label may be the empty-value choice ("Ad-hoc (no plan)"); a
    // partial match never picks a placeholder.
    const find = (ls: Array<{ value: string; label: string }>) =>
      ls.find(
        (o) => o.label.trim().toLowerCase() === want || (o.value !== '' && o.value === value),
      ) ?? ls.find((o) => o.value !== '' && o.label.toLowerCase().includes(want));
    // Lists fill in after a load or a search: poll for the option for a while.
    const waitFor = async (ms: number) => {
      const until = Date.now() + ms;
      for (;;) {
        const ls = await loc
          .locator('option')
          .evaluateAll((os) =>
            (os as HTMLOptionElement[]).map((o) => ({ value: o.value, label: o.label || o.text })),
          );
        const h = find(ls);
        if (h || Date.now() > until) return h;
        await page.waitForTimeout(500);
      }
    };
    // A list that a previous step adds to (a new block or room) can take a
    // while to refresh after a slow save.
    let hit = await waitFor(search ? 3_000 : 30_000);
    // Long directories list the first entries only: "type part of the name in
    // the search box, then choose" (the manual's wording for these lists).
    // Some searches match one word only, so the first word is tried next.
    const terms = [value, value.split(/\s+/)[0] ?? value].filter((t, i, a) => a.indexOf(t) === i);
    for (const term of search && !hit ? terms : []) {
      await search?.fill(term, { timeout });
      await settleQuiet(page);
      hit = await waitFor(8_000);
      if (hit) break;
    }
    if (!hit) throw new Error(`option "${value}" is not in the list`);
    await chooseAndHold(loc, page, hit.value, timeout);
    return;
  }
  // Searchable combobox / autocomplete: type, then choose the first matching option.
  await loc.click({ timeout });
  if (value) {
    await loc.fill(value, { timeout }).catch(async () => {
      await page.keyboard.type(value);
    });
  }
  const option = value
    ? page
        .getByRole('option', {
          name: new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
        })
        .first()
    : page.getByRole('option').first();
  await option.click({ timeout });
}

async function act(
  page: Page,
  env: RunEnv,
  app: NonNullable<PersonaTask['app']>,
  action: StepAction,
  target: StepTarget,
  value: string | undefined,
  selectFirst: boolean,
): Promise<void> {
  const timeout = env.timeoutMs ?? 10_000;
  const v = value === undefined ? undefined : expandValue(value, env);
  if (action === 'goto') {
    const res = await page.goto(
      new URL(expandValue(target.url ?? '/', env), env.baseUrl(app)).toString(),
      {
        timeout: 60_000,
      },
    );
    if (res && res.status() >= 400) throw new Error(`page answered HTTP ${res.status()}`);
    return;
  }
  if (action === 'expectUrl') {
    const want = expandValue(target.url ?? '', env);
    await page.waitForURL((u) => u.pathname.includes(want) || u.href.includes(want), {
      timeout: 20_000,
    });
    return;
  }
  const loc = locate(page, target, env);
  switch (action) {
    case 'click': {
      const href = await loc.getAttribute('href', { timeout }).catch(() => null);
      await loc.click({ timeout });
      await waitWhileBusy(page, env);
      if (href?.startsWith('/') && !href.startsWith('/api/')) {
        // Client-side navigation can lag behind the click on a busy host:
        // wait for the address the link names, and click once more if it never came.
        const path = href.split(/[?#]/)[0] ?? href;
        const arrived = () =>
          page
            .waitForURL((u) => u.pathname === path, { timeout: 15_000 })
            .then(
              () => true,
              () => false,
            );
        if (!(await arrived())) {
          await loc.click({ timeout }).catch(() => undefined);
          if (!(await arrived())) throw new Error(`the link did not open ${path}`);
        }
      }
      return;
    }
    case 'fill':
      await loc.fill(v ?? '', { timeout });
      return;
    case 'select': {
      const search = target.label
        ? page.getByLabel(`${expandValue(target.label, env)} search`, { exact: true }).first()
        : undefined;
      const hasSearch = search ? (await search.count()) > 0 : false;
      await selectIn(loc, page, v, selectFirst, timeout, hasSearch ? search : undefined);
      return;
    }
    case 'check':
      await loc.check({ timeout });
      return;
    case 'press':
      await loc.press(v ?? 'Enter', { timeout });
      return;
    case 'expect':
      await loc.waitFor({ state: 'visible', timeout: Math.max(timeout, 15_000) });
      return;
    default:
      throw new Error(`unsupported action ${String(action)}`);
  }
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 4_000 }).catch(() => undefined);
}

async function isVisible(
  page: Page,
  t: StepTarget,
  env: RunEnv,
  timeout = 2_500,
): Promise<boolean> {
  try {
    await locate(page, t, env).waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

/** Headings, buttons, links and field labels on screen: what a reader of the drift list needs. */
/**
 * Init script: keeps the text of every element added to the page (last 400),
 * so a confirmation toast that disappears before the result check ("Leave
 * request recorded.") still counts as shown.
 */
export const MESSAGE_LOG_JS = `(() => {
  const log = (window.__t12Seen = window.__t12Seen || []);
  const SEL = '[role=status],[role=alert],[aria-live],[data-sonner-toast]';
  const push = (t) => {
    const s = (t || '').replace(/\\s+/g, ' ').trim();
    if (s && s.length < 400) { log.push(s); if (log.length > 400) log.shift(); }
  };
  const start = () => new MutationObserver((ms) => {
    for (const m of ms) {
      const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const live = target && target.closest(SEL);
      if (live) { push(live.innerText || live.textContent); continue; }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(SEL)) push(n.innerText || n.textContent);
        for (const c of n.querySelectorAll(SEL)) push(c.innerText || c.textContent);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})()`;

async function seenText(page: Page, text: string): Promise<boolean> {
  const seen = (await page.evaluate('window.__t12Seen || []').catch(() => [])) as string[];
  const want = text.toLowerCase();
  return seen.some((s) => s.toLowerCase().includes(want));
}

// Plain JavaScript source: a function literal would be compiled by tsx/esbuild
// with helpers (__name) that do not exist in the browser.
const SCREEN_SUMMARY_JS = `(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const txt = (e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim();
  const take = (sel, n) => [...new Set([...document.querySelectorAll(sel)].filter(vis).map(txt).filter(Boolean))]
    .slice(0, n).map((s) => s.slice(0, 60));
  return [
    'url ' + location.pathname,
    'headings: ' + take('h1,h2,h3', 8).join(' | '),
    'buttons: ' + take('button,[role=button],[role=tab]', 25).join(' | '),
    'links: ' + take('main a', 15).join(' | '),
    'labels: ' + take('label', 20).join(' | '),
    'alerts: ' + take('[role=alert],[role=status],[aria-live]', 5).join(' | '),
  ].join('; ');
})()`;

/** Headings, buttons, links and field labels on screen: what a reader of the drift list needs. */
export async function screenSummary(page: Page): Promise<string> {
  return page
    .evaluate(SCREEN_SUMMARY_JS)
    .then((s) => String(s))
    .catch(() => `url ${new URL(page.url()).pathname}`);
}

async function screenshot(page: Page, env: RunEnv, name: string): Promise<string | undefined> {
  mkdirSync(env.screensDir, { recursive: true });
  const file = join(env.screensDir, `${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: true, timeout: 15_000 });
    return file;
  } catch {
    return undefined;
  }
}

interface StepRun {
  verdict: StepVerdict;
  record: StepRecord;
}

async function runStep(
  page: Page,
  env: RunEnv,
  persona: PersonaScript,
  task: PersonaTask,
  step: PersonaStep,
  previousFailed: boolean,
  serverErrors: Array<{ status: number; url: string }>,
): Promise<StepRun> {
  const started = Date.now();
  const app = task.app ?? 'web';
  const base = {
    persona: persona.persona,
    task: task.id,
    manualRef: task.manualRef,
    n: step.n,
    manualText: step.manualText,
    action: step.action,
  };
  if (previousFailed) {
    const verdict = classifyStep(step, { primaryOk: false, appErrors: [], previousFailed: true });
    return { verdict, record: { ...base, cls: verdict.cls, reason: verdict.reason, ms: 0 } };
  }
  serverErrors.length = 0;
  const bodyBefore = await page
    .locator('body')
    .innerText({ timeout: 3_000 })
    .catch(() => '');
  const alertsBefore = await page
    .getByRole('alert')
    .allInnerTexts()
    .catch(() => [] as string[]);
  let primaryOk = true;
  let primaryError: string | undefined;
  try {
    await act(page, env, app, step.action, step.target, step.value, step.selectFirst ?? false);
    await settle(page);
  } catch (err) {
    primaryOk = false;
    primaryError = (err as Error).message.split('\n')[0]?.slice(0, 200);
    // Close a list or dialog the failed step may have left open.
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  const limitationSeen = step.limitation
    ? await isVisible(page, step.limitation.signal, env)
    : false;
  let altOk: boolean | undefined;
  if (!primaryOk && step.alt && !limitationSeen) {
    try {
      await act(
        page,
        env,
        app,
        step.alt.action ?? step.action,
        step.alt.target,
        step.alt.value ?? step.value,
        step.selectFirst ?? false,
      );
      await settle(page);
      altOk = true;
    } catch {
      altOk = false;
    }
  }
  const bodyText = await page
    .locator('body')
    .innerText({ timeout: 5_000 })
    .catch(() => '');
  const alerts = await page
    .getByRole('alert')
    .allInnerTexts()
    .catch(() => [] as string[]);
  const expected = step.action === 'expect' ? (step.target.text ?? step.target.name) : undefined;
  const appErrors = pageErrors({
    bodyText,
    bodyBefore,
    alerts,
    alertsBefore,
    serverErrors: [...serverErrors],
    ...(expected ? { expected } : {}),
  });
  const accessDenied =
    !primaryOk && (await isVisible(page, { role: 'heading', name: 'Access denied' }, env, 1_000));
  const verdict = classifyStep(step, {
    primaryOk,
    ...(primaryError ? { primaryError } : {}),
    ...(altOk !== undefined ? { altOk } : {}),
    limitationSeen,
    appErrors,
    accessDenied,
  });
  const finding = env.pending?.get(`persona:${persona.persona}:${task.id}:${step.n}`);
  if (finding && verdict.cls === 'drift' && !verdict.completed) {
    verdict.cls = 'fail-app';
    verdict.reason = `known app defect ${finding}: ${verdict.reason}`;
  }
  if (verdict.completed && step.capture) {
    const m = new RegExp(step.capture.regex).exec(bodyText);
    if (m?.[1]) env.vars.set(step.capture.name, m[1]);
  }
  const record: StepRecord = {
    ...base,
    cls: verdict.cls,
    reason: verdict.reason,
    ms: Date.now() - started,
  };
  if (verdict.cls === 'drift' || verdict.cls === 'confusing') {
    if (step.alt && altOk) {
      record.observed = step.alt.observed;
      record.suggested = step.alt.suggested;
    } else if (step.confusing && primaryOk) {
      record.observed = step.confusing.observed;
      record.suggested = step.confusing.suggested;
    } else if (step.limitation) {
      record.observed = `The limitation is gone: the step works. ${verdict.reason}`;
      record.suggested = `Remove the known limitation: "${step.limitation.manualText}"`;
    } else {
      record.observed = `${verdict.reason}. Screen: ${await screenSummary(page)}`;
    }
  }
  if (verdict.cls === 'fail-app' || (verdict.cls === 'drift' && !verdict.completed)) {
    record.reason = `${record.reason}. Screen: ${await screenSummary(page)}`;
  }
  if (verdict.cls !== 'pass') {
    const shot = await screenshot(page, env, `${persona.persona}-${task.id}-${step.n}`);
    if (shot) record.screenshot = shot;
  }
  return { verdict, record };
}

export async function runTask(
  page: Page,
  env: RunEnv,
  persona: PersonaScript,
  task: PersonaTask,
): Promise<TaskRecord> {
  const head = {
    persona: persona.persona,
    task: task.id,
    manualRef: task.manualRef,
    goal: task.goal,
  };
  const missing = (task.requires ?? []).filter((r) => !env.passed.has(r));
  if (missing.length > 0) {
    const reason = `prerequisite task did not pass: ${missing.join(', ')}`;
    return {
      ...head,
      cls: 'blocked',
      reason,
      steps: task.steps.map((s) => ({
        persona: persona.persona,
        task: task.id,
        manualRef: task.manualRef,
        n: s.n,
        manualText: s.manualText,
        action: s.action,
        cls: 'blocked' as const,
        reason,
        ms: 0,
      })),
    };
  }
  const serverErrors: Array<{ status: number; url: string }> = [];
  // Only messages shown during this task count for its result.
  await page.evaluate('window.__t12Seen && (window.__t12Seen.length = 0)').catch(() => undefined);
  const onResponse = (r: Response) => {
    if (r.status() >= 500)
      serverErrors.push({ status: r.status(), url: new URL(r.url()).pathname });
  };
  page.on('response', onResponse);
  // A user closes an open dialog or list before starting the next task.
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.keyboard.press('Escape').catch(() => undefined);
  const verdicts: StepVerdict[] = [];
  const records: StepRecord[] = [];
  let failed = false;
  try {
    for (const step of task.steps) {
      const { verdict, record } = await runStep(
        page,
        env,
        persona,
        task,
        step,
        failed,
        serverErrors,
      );
      verdicts.push(verdict);
      records.push(record);
      if (!verdict.completed) failed = true;
    }
    let outcome: { ok: boolean; reason?: string } = { ok: !failed };
    if (!failed) {
      try {
        if (task.outcome.expectText) {
          const want = expandValue(task.outcome.expectText, env);
          if (!(await seenText(page, want))) {
            // Saves can take tens of seconds on a loaded host ("Saving…").
            await locate(page, { text: want })
              .waitFor({ state: 'visible', timeout: 45_000 })
              .catch(async (err: unknown) => {
                if (!(await seenText(page, want))) throw err;
              });
          }
        }
        if (task.outcome.expectUrl) {
          const want = expandValue(task.outcome.expectUrl, env);
          await page.waitForURL((u) => u.href.includes(want), { timeout: 20_000 });
        }
      } catch {
        const alt = task.outcome.alt;
        const altShown = alt
          ? await page
              .getByText(expandValue(alt.expectText, env))
              .or(page.getByRole('button', { name: expandValue(alt.expectText, env) }))
              .first()
              .waitFor({ state: 'visible', timeout: 10_000 })
              .then(
                () => true,
                () => false,
              )
          : false;
        const shot = await screenshot(page, env, `${persona.persona}-${task.id}-result`);
        if (alt && altShown) {
          const n = (task.steps.at(-1)?.n ?? 0) + 1;
          const rec: StepRecord = {
            persona: persona.persona,
            task: task.id,
            manualRef: task.manualRef,
            n,
            manualText: task.outcome.manualResult ?? task.outcome.expectText ?? '',
            action: 'result',
            cls: 'drift',
            reason: alt.observed,
            observed: alt.observed,
            suggested: alt.suggested,
            ms: 0,
            ...(shot ? { screenshot: shot } : {}),
          };
          records.push(rec);
          verdicts.push({ cls: 'drift', completed: true, reason: alt.observed });
          const t = classifyTask(verdicts, { ok: true });
          env.passed.add(`${persona.persona}:${task.id}`);
          return { ...head, cls: t.cls, reason: t.reason, steps: records };
        }
        outcome = {
          ok: false,
          reason: `the result the manual describes was not shown (${task.outcome.expectText ?? task.outcome.expectUrl ?? ''}). Screen: ${await screenSummary(page)}${shot ? ` [${shot}]` : ''}`,
        };
      }
    }
    const t = classifyTask(verdicts, outcome);
    if (t.cls === 'passed' || t.cls === 'passed-with-drift')
      env.passed.add(`${persona.persona}:${task.id}`);
    return { ...head, cls: t.cls, reason: t.reason, steps: records };
  } finally {
    page.off('response', onResponse);
  }
}
