/**
 * Step and task classification for persona UAT (t12 plan).
 *
 * Step classes:
 *  - pass: the manual's way worked and the screen showed no error.
 *  - fail-app: the app failed: a 5xx answer, an error page, an error alert or
 *    Access denied where the manual says the role may work.
 *  - drift: the manual names a control, label or behaviour the app does not
 *    have (renamed, moved, or a known limitation that no longer applies).
 *  - confusing: the step only works with knowledge the manual does not give.
 *  - blocked: a prerequisite is missing (an earlier step did not complete, or
 *    the app still shows a limitation the manual documents).
 */
import type { PersonaStep } from './persona-schema.js';

export type StepClass = 'pass' | 'fail-app' | 'drift' | 'confusing' | 'blocked';
export type TaskClass = 'passed' | 'passed-with-drift' | 'failed' | 'blocked';

export interface StepObservation {
  /** The step done the manual's way succeeded. */
  primaryOk: boolean;
  primaryError?: string;
  /** The script's alternative (alt) was tried and succeeded. */
  altOk?: boolean;
  /** The manual's limitation signal was visible. */
  limitationSeen?: boolean;
  /** 5xx answers, error pages and error alerts seen during the step. */
  appErrors: string[];
  /** An "Access denied" card was on screen after the step. */
  accessDenied?: boolean;
  /** An earlier step of the task did not complete. */
  previousFailed?: boolean;
}

export interface StepVerdict {
  cls: StepClass;
  /** False when the task cannot go on after this step. */
  completed: boolean;
  reason: string;
}

export function classifyStep(step: PersonaStep, o: StepObservation): StepVerdict {
  if (o.previousFailed) {
    return { cls: 'blocked', completed: false, reason: 'an earlier step did not complete' };
  }
  if (step.limitation && o.limitationSeen) {
    return {
      cls: 'blocked',
      completed: false,
      reason: `known limitation documented in the manual (${step.limitation.manualRef}): ${step.limitation.manualText}`,
    };
  }
  const errors = o.appErrors.join('; ');
  if (o.primaryOk) {
    if (o.appErrors.length > 0) return { cls: 'fail-app', completed: false, reason: errors };
    if (step.limitation) {
      return {
        cls: 'drift',
        completed: true,
        reason: `the manual's known limitation no longer applies: ${step.limitation.manualText}`,
      };
    }
    if (step.confusing)
      return { cls: 'confusing', completed: true, reason: step.confusing.observed };
    return { cls: 'pass', completed: true, reason: '' };
  }
  if (o.accessDenied) {
    return {
      cls: 'fail-app',
      completed: false,
      reason: `Access denied${errors ? `; ${errors}` : ''}`,
    };
  }
  if (o.appErrors.length > 0) return { cls: 'fail-app', completed: false, reason: errors };
  if (step.alt && o.altOk) {
    return { cls: step.alt.kind, completed: true, reason: step.alt.observed };
  }
  if (step.optional) {
    return { cls: 'pass', completed: true, reason: 'optional step does not apply to this data' };
  }
  return {
    cls: 'drift',
    completed: false,
    reason: `${step.alt ? 'neither the manual way nor the known alternative worked' : 'the control the manual names was not found'}${o.primaryError ? `: ${o.primaryError}` : ''}`,
  };
}

export function classifyTask(
  steps: readonly StepVerdict[],
  outcome: { ok: boolean; reason?: string },
): { cls: TaskClass; reason: string } {
  const blocked = steps.find((s) => s.cls === 'blocked' && s.reason.startsWith('known limitation'));
  if (blocked) return { cls: 'blocked', reason: blocked.reason };
  const broken = steps.find((s) => !s.completed);
  if (broken) return { cls: 'failed', reason: `${broken.cls}: ${broken.reason}` };
  if (!outcome.ok) return { cls: 'failed', reason: outcome.reason ?? 'expected result not shown' };
  if (steps.some((s) => s.cls === 'drift' || s.cls === 'confusing')) {
    return { cls: 'passed-with-drift', reason: '' };
  }
  return { cls: 'passed', reason: '' };
}

/** How a step / task class is recorded in results.json (fail fails the weekly job). */
export function recordAs(cls: StepClass | TaskClass): true | false | 'skip' {
  if (cls === 'blocked') return 'skip';
  if (cls === 'fail-app' || cls === 'failed') return false;
  return true;
}

const ERROR_PAGE_RE =
  /Something went wrong|Application error|Internal Server Error|Unhandled Runtime Error|This page could not be found/i;
const ERROR_ALERT_RE =
  /fail|could not|couldn't|error|unavailable|not authori[sz]ed|denied|went wrong|invalid/i;

/**
 * In-page error messages the manual documents as failures (Appendix C), found
 * in the body text whether or not the app marks them up as alerts.
 */
const ERROR_TEXT_RE =
  /You do not have permission to make this change[^\n]*|The [a-z ]+ change could not be saved\.?[^\n]*|Failed to [a-z][^\n]{0,80}|[A-Z][a-z]+ could not be loaded\.?[^\n]{0,60}|Your role cannot view this\.?/g;

export function errorTexts(bodyText: string): string[] {
  return (bodyText.match(ERROR_TEXT_RE) ?? []).map((s) => s.trim().slice(0, 200));
}

/** Error signals from what the page showed after a step. */
export function pageErrors(o: {
  bodyText: string;
  /** Body text before the step: error messages already on screen are not new. */
  bodyBefore?: string;
  alerts: readonly string[];
  alertsBefore?: readonly string[];
  serverErrors: ReadonlyArray<{ status: number; url: string }>;
  /** Text the step itself expects (an expected message is not an error). */
  expected?: string;
}): string[] {
  const out: string[] = [];
  for (const r of o.serverErrors) out.push(`HTTP ${r.status} ${r.url}`);
  const before = errorTexts(o.bodyBefore ?? '');
  for (const t of errorTexts(o.bodyText)) {
    const i = before.indexOf(t);
    if (i >= 0) {
      before.splice(i, 1);
      continue;
    }
    if (o.expected && t.toLowerCase().includes(o.expected.toLowerCase())) continue;
    out.push(`message: ${t}`);
  }
  const page = ERROR_PAGE_RE.exec(o.bodyText);
  if (page && !(o.expected && page[0].toLowerCase().includes(o.expected.toLowerCase())))
    out.push(`error page: ${page[0]}`);
  const norm = (a: string) => a.replace(/\s+/g, ' ').trim();
  const alertsBefore = (o.alertsBefore ?? []).map(norm);
  for (const a of o.alerts) {
    const t = norm(a);
    if (!t || !ERROR_ALERT_RE.test(t)) continue;
    if (alertsBefore.includes(t)) continue;
    if (o.expected && t.toLowerCase().includes(o.expected.toLowerCase())) continue;
    if (out.some((m) => m.startsWith('message: ') && t.includes(m.slice(9, 60)))) continue;
    out.push(`alert: ${t.slice(0, 200)}`);
  }
  return out;
}
