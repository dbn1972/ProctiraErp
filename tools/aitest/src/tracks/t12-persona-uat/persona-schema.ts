/**
 * Persona task scripts (t12 plan, "Harness design").
 *
 * A persona script is the user manual turned into steps. Each step keeps the
 * manual sentence it came from (`manualText`) and targets the control by the
 * name the manual gives it (button label, field label, menu entry), through
 * Playwright role / label / text locators. A control the app renamed or moved
 * therefore shows up as doc drift instead of being silently followed.
 *
 * When the agent that wrote the script found the manual's way blocked but the
 * goal reachable another way, the step carries `alt`: the way the app really
 * works today and a classification (`drift` = the manual names something the
 * screen does not have; `confusing` = the step needs knowledge the manual does
 * not give). The runner always tries the manual's way first, so a later manual
 * or app change that makes the manual right again turns the step back to pass.
 *
 * `limitation` marks a step the manual documents as not working ("Known
 * limitation"). When the app still shows the limitation the task is reported
 * `blocked` with the manual's reason; when it does not, the step is drift
 * (the limitation is out of date).
 */
import { findRef, plainText, type ManualIndex } from './extract-manual.js';

export const STEP_ACTIONS = [
  'goto',
  'click',
  'fill',
  'select',
  'check',
  'press',
  'expect',
  'expectUrl',
] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export const ARIA_ROLES = [
  'button',
  'link',
  'textbox',
  'combobox',
  'option',
  'checkbox',
  'radio',
  'heading',
  'tab',
  'menuitem',
  'row',
  'cell',
  'dialog',
  'alert',
  'status',
  'navigation',
  'listbox',
  'spinbutton',
  'searchbox',
] as const;
export type AriaRole = (typeof ARIA_ROLES)[number];

export interface StepTarget {
  role?: AriaRole;
  name?: string;
  label?: string;
  text?: string;
  placeholder?: string;
  /** For goto: a path on the persona's app (web, admin-console, registration-portal). */
  url?: string;
  /** Exact accessible-name / text match. Default false (substring, case-insensitive). */
  exact?: boolean;
  /** Restrict the locator to this region (dialog, form or section), found by role + name. */
  within?: { role: AriaRole; name?: string };
  /** Which match when several exist: 'first' (default) or 'last'. */
  nth?: 'first' | 'last';
}

export interface StepAlt {
  kind: 'drift' | 'confusing';
  action?: StepAction;
  target: StepTarget;
  value?: string;
  /** What the screen shows instead, in the screen's own words. */
  observed: string;
  /** Proposed manual text for the next revision. */
  suggested: string;
}

export interface PersonaStep {
  n: number;
  /** The manual sentence (bold removed) this step follows. */
  manualText: string;
  action: StepAction;
  target: StepTarget;
  /**
   * fill / select / press value. Tokens: `{{today}}`, `{{todayPlus:N}}`
   * (YYYY-MM-DD), `{{nowLocal}}`, `{{nowPlusHours:N}}` (YYYY-MM-DDTHH:mm),
   * `{{run}}` (short run id), `{{runAlpha}}` (the run id in letters),
   * `{{password}}`, `{{username}}`, `{{var:name}}`.
   */
  value?: string;
  /** select: choose the first real option when no value is given. */
  selectFirst?: boolean;
  /** After the step, store the text matched by this regex (group 1) from the page as {{var:name}}. */
  capture?: { name: string; regex: string };
  alt?: StepAlt;
  /**
   * The step works, but only with knowledge the manual does not give (for
   * example which of several same-named choices works for this role). Reported
   * as `confusing` whenever the step passes.
   */
  confusing?: { observed: string; suggested: string };
  /** A "Known limitation" of the manual (`manualRef` is the section that states it). */
  limitation?: { manualRef: string; manualText: string; signal: StepTarget };
  /** Step only applies to some data (e.g. "If you have more than one child"); a miss is not drift. */
  optional?: boolean;
}

export interface TaskOutcome {
  expectText?: string;
  expectUrl?: string;
  /**
   * The result the app really shows when it differs from the manual's
   * (checked when expectText is not shown). A match makes the task
   * passed-with-drift with one drift row for the result.
   */
  alt?: { expectText: string; observed: string; suggested: string };
  /** Result sentence from the manual. */
  manualResult?: string;
}

export interface PersonaTask {
  id: string;
  manualRef: string;
  goal: string;
  /** Which app the task runs in. Default 'web'. */
  app?: 'web' | 'admin-console' | 'registration-portal';
  /** Other persona tasks that must have passed first (`<persona>:<task>`). */
  requires?: string[];
  steps: PersonaStep[];
  outcome: TaskOutcome;
}

export interface PersonaScript {
  persona: string;
  /** UAT role user prefix, e.g. uat-teacher. */
  user: string;
  role: string;
  tenant: 'S' | 'platform';
  login: 'web-form' | 'admin-console-form';
  manual: { path: string; sha256: string };
  tasks: PersonaTask[];
}

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Problems in one persona script; empty when it is valid. */
export function validatePersona(p: unknown, index?: ManualIndex): string[] {
  const errs: string[] = [];
  const s = p as Partial<PersonaScript>;
  if (!s || typeof s !== 'object') return ['persona script is not an object'];
  if (!s.persona || !ID_RE.test(s.persona)) errs.push('persona must be a lowercase id');
  if (!s.user || !/^uat-[a-z-]+$/.test(s.user)) errs.push('user must be a uat-* role user prefix');
  if (!s.role) errs.push('role is required');
  if (s.tenant !== 'S' && s.tenant !== 'platform') errs.push('tenant must be S or platform');
  if (s.login !== 'web-form' && s.login !== 'admin-console-form')
    errs.push('login must be web-form or admin-console-form');
  if (!s.manual?.path || !/^[0-9a-f]{64}$/.test(s.manual.sha256 ?? ''))
    errs.push('manual.path and manual.sha256 are required');
  if (index && s.manual && s.manual.sha256 !== index.manual.sha256)
    errs.push(`manual.sha256 ${s.manual.sha256} differs from the index ${index.manual.sha256}`);
  if (!Array.isArray(s.tasks) || s.tasks.length === 0) {
    errs.push('tasks must be a non-empty array');
    return errs;
  }
  const seen = new Set<string>();
  for (const t of s.tasks) {
    const where = `task ${t?.id ?? '?'}`;
    if (!t?.id || !ID_RE.test(t.id)) errs.push(`${where}: id must be a lowercase id`);
    if (seen.has(t.id)) errs.push(`${where}: duplicate id`);
    seen.add(t.id);
    if (!t.goal) errs.push(`${where}: goal is required`);
    if (!t.manualRef?.includes(' § '))
      errs.push(`${where}: manualRef must be '<chapter> § <heading>'`);
    const ref = index && t.manualRef ? findRef(index, t.manualRef) : undefined;
    if (index && t.manualRef && !ref)
      errs.push(`${where}: manualRef not in the manual: ${t.manualRef}`);
    if (!t.outcome || (!t.outcome.expectText && !t.outcome.expectUrl))
      errs.push(`${where}: outcome needs expectText or expectUrl`);
    if (
      t.outcome?.alt &&
      (!t.outcome.alt.expectText || !t.outcome.alt.observed || !t.outcome.alt.suggested)
    )
      errs.push(`${where}: outcome.alt needs expectText, observed and suggested`);
    if (!Array.isArray(t.steps) || t.steps.length === 0) {
      errs.push(`${where}: steps must be a non-empty array`);
      continue;
    }
    let last = 0;
    for (const st of t.steps) {
      const sw = `${where} step ${st?.n ?? '?'}`;
      if (!Number.isInteger(st.n) || st.n <= last) errs.push(`${sw}: n must increase`);
      last = st.n;
      if (!st.manualText) errs.push(`${sw}: manualText is required`);
      if (!(STEP_ACTIONS as readonly string[]).includes(st.action))
        errs.push(`${sw}: unknown action ${String(st.action)}`);
      errs.push(...validateTarget(st.target, st.action, sw));
      if ((st.action === 'fill' || st.action === 'press') && st.value === undefined)
        errs.push(`${sw}: ${st.action} needs a value`);
      if (st.action === 'select' && st.value === undefined && !st.selectFirst)
        errs.push(`${sw}: select needs a value or selectFirst`);
      if (st.alt) {
        if (st.alt.kind !== 'drift' && st.alt.kind !== 'confusing')
          errs.push(`${sw}: alt.kind must be drift or confusing`);
        if (!st.alt.observed || !st.alt.suggested)
          errs.push(`${sw}: alt needs observed and suggested text`);
        errs.push(...validateTarget(st.alt.target, st.alt.action ?? st.action, `${sw} alt`));
      }
      if (st.confusing && (!st.confusing.observed || !st.confusing.suggested))
        errs.push(`${sw}: confusing needs observed and suggested text`);
      if (st.limitation) {
        if (!st.limitation.manualText) errs.push(`${sw}: limitation.manualText is required`);
        errs.push(...validateTarget(st.limitation.signal, 'expect', `${sw} limitation`));
        if (index && !limitationFound(index, st.limitation.manualRef, st.limitation.manualText))
          errs.push(
            `${sw}: limitation text is not a known limitation of ${st.limitation.manualRef}`,
          );
      }
      if (ref && !manualTextFound(index as ManualIndex, t.manualRef, st.manualText))
        errs.push(`${sw}: manualText is not in the manual section ${t.manualRef}`);
    }
  }
  return errs;
}

function validateTarget(t: StepTarget | undefined, action: StepAction, where: string): string[] {
  if (!t || typeof t !== 'object') return [`${where}: target is required`];
  if (action === 'goto' || action === 'expectUrl')
    return t.url ? [] : [`${where}: ${action} needs target.url`];
  if (t.role && !(ARIA_ROLES as readonly string[]).includes(t.role))
    return [`${where}: unknown role ${t.role}`];
  if (!t.role && !t.label && !t.text && !t.placeholder)
    return [`${where}: target needs role, label, text or placeholder`];
  return [];
}

/**
 * True when the step's manualText is one of the section's numbered steps or
 * its result, or appears word for word in the manual section (screen
 * sections: field and button tables, known limitations).
 */
export function manualTextFound(index: ManualIndex, ref: string, text: string): boolean {
  const hit = findRef(index, ref);
  if (!hit) return false;
  const want = plainText(text);
  const { heading } = hit;
  if ((heading.steps ?? []).some((s) => s.text === want || s.text.includes(want))) return true;
  if (heading.result && heading.result.includes(want)) return true;
  if ((heading.body ?? []).some((l) => l.includes(want))) return true;
  return want === heading.title;
}

/** True when `text` is (part of) one of the known limitations of the section `ref`. */
export function limitationFound(index: ManualIndex, ref: string, text: string): boolean {
  const want = plainText(text);
  return (findRef(index, ref)?.heading.limitations ?? []).some((l) => l.includes(want));
}
