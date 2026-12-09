/**
 * Turns failing cases into findings (one per app × check × rule), assigns a
 * severity from the WCAG level and the impact, and writes the per-route table
 * and the proposed pending-fixes list.
 */
import type { Finding } from '../../foundation/index.js';

export type Check = 'load' | 'axe' | 'keyboard' | 'names' | 'zoom' | 'motion' | 'indic';
export type Severity = Finding['severity'];

export interface RuleMeta {
  severity: Severity;
  wcag: string;
  expected: string;
  heuristic?: boolean;
}

/** Harness rules (axe rules use axeRuleMeta). */
export const RULES: Readonly<Record<string, RuleMeta>> = {
  'load:renders': {
    severity: 'medium',
    wcag: 'precondition',
    expected:
      'the screen renders for the role the manual names (no 5xx, error page or sign-in bounce)',
  },
  'keyboard:reachable': {
    severity: 'high',
    wcag: '2.1.1 Keyboard (A)',
    expected: 'every visible interactive element is reachable with Tab',
  },
  'keyboard:no-trap': {
    severity: 'high',
    wcag: '2.1.2 No Keyboard Trap (A)',
    expected:
      'Tab moves focus through the page and out of it; focus never loops in a non-modal region',
  },
  'keyboard:focus-visible': {
    severity: 'medium',
    wcag: '2.4.7 Focus Visible (AA)',
    expected:
      'every focused element shows a visible focus indicator (outline, ring, border or colour change)',
    heuristic: true,
  },
  'keyboard:focus-order': {
    severity: 'low',
    wcag: '2.4.3 Focus Order (A)',
    expected: 'focus does not jump up inside a column or backwards inside a row within a landmark',
    heuristic: true,
  },
  'keyboard:skip-link': {
    severity: 'low',
    wcag: '2.4.1 Bypass Blocks (A)',
    expected:
      'a skip link, when present, moves focus to its target; without one the page has a main landmark',
  },
  'keyboard:dialog-focus-in': {
    severity: 'medium',
    wcag: '2.4.3 Focus Order (A)',
    expected: 'opening a dialog from the keyboard moves focus into it',
  },
  'keyboard:dialog-escape': {
    severity: 'medium',
    wcag: '2.1.2 No Keyboard Trap (A)',
    expected: 'Escape closes an open dialog',
  },
  'keyboard:dialog-focus-return': {
    severity: 'medium',
    wcag: '2.4.3 Focus Order (A)',
    expected: 'closing a dialog returns focus to the control that opened it',
  },
  'names:control-name': {
    severity: 'high',
    wcag: '4.1.2 Name, Role, Value (A)',
    expected:
      'every button, link and form control has an accessible name in the accessibility tree',
  },
  'names:image-name': {
    severity: 'medium',
    wcag: '1.1.1 Non-text Content (A)',
    expected: 'every non-decorative image has a text alternative',
  },
  'names:landmark-main': {
    severity: 'low',
    wcag: '1.3.1 Info and Relationships (A)',
    expected: 'the screen has exactly one main landmark',
  },
  'names:landmark-nav': {
    severity: 'low',
    wcag: '1.3.1 Info and Relationships (A)',
    expected: 'signed-in screens expose their navigation as a navigation landmark',
  },
  'names:heading-h1': {
    severity: 'low',
    wcag: '2.4.6 Headings and Labels (AA), 1.3.1',
    expected: 'the screen has a level-1 heading',
  },
  'zoom:reflow': {
    severity: 'medium',
    wcag: '1.4.10 Reflow (AA)',
    expected: 'at 200 % zoom (640 CSS px wide) the document does not scroll horizontally',
  },
  'zoom:content-offscreen': {
    severity: 'medium',
    wcag: '1.4.10 Reflow (AA), 1.4.4 Resize Text (AA)',
    expected: 'at 200 % zoom no control is cut off outside the viewport',
  },
  'zoom:text-clipped': {
    severity: 'low',
    wcag: '1.4.4 Resize Text (AA)',
    expected: 'at 200 % zoom no button, link, label or heading text is cut off by its box',
    heuristic: true,
  },
  'motion:reduced-motion': {
    severity: 'low',
    wcag: '2.3.3 Animation from Interactions (AAA, advisory), 2.2.2 Pause, Stop, Hide (A)',
    expected: 'with prefers-reduced-motion: reduce no animation longer than 0.1 s runs after load',
  },
  'motion:autoplay': {
    severity: 'medium',
    wcag: '2.2.2 Pause, Stop, Hide (A), 1.4.2 Audio Control (A)',
    expected: 'no auto-playing media or carousel without a pause control',
  },
  'indic:fonts': {
    severity: 'high',
    wcag: 'test environment',
    expected: 'the test browser has a font for every supported Indian locale and Arabic',
  },
  'indic:lang': {
    severity: 'medium',
    wcag: '3.1.1 Language of Page (A)',
    expected: 'html lang matches the selected locale',
  },
  'indic:dir': {
    severity: 'medium',
    wcag: '1.3.2 Meaningful Sequence (A)',
    expected: 'html dir is rtl for Arabic and ltr for the Indian locales',
  },
  'indic:script-present': {
    severity: 'low',
    wcag: '3.1.1 Language of Page (A)',
    expected: 'a screen in an Indian locale shows text in that script (it is translated)',
  },
  'indic:glyphs': {
    severity: 'high',
    wcag: '1.4.4 / readability',
    expected: 'script text renders with a font that has its glyphs (no tofu boxes)',
  },
  'indic:text-clipped': {
    severity: 'low',
    wcag: '1.4.4 Resize Text (AA)',
    expected: 'translated button, link, label and heading text is not cut off',
    heuristic: true,
  },
  'indic:rtl-layout': {
    severity: 'low',
    wcag: '1.3.2 Meaningful Sequence (A)',
    expected: 'in Arabic the side navigation sits on the right',
    heuristic: true,
  },
};

const NAME_RULES = new Set([
  'button-name',
  'link-name',
  'label',
  'input-button-name',
  'select-name',
  'aria-command-name',
  'aria-input-field-name',
  'aria-toggle-field-name',
]);

export function axeRuleMeta(rule: string, impact: string | null | undefined, help = ''): RuleMeta {
  const severity: Severity = NAME_RULES.has(rule)
    ? 'high'
    : impact === 'critical'
      ? 'high'
      : impact === 'serious'
        ? 'medium'
        : 'low';
  return {
    severity,
    wcag: `axe ${rule}${impact ? ` (${impact})` : ''}`,
    expected: help ? `axe-core: ${help}` : `axe-core rule ${rule} passes`,
  };
}

export interface FailedCase {
  caseId: string;
  app: string;
  route: string;
  check: Check;
  rule: string;
  detail: string;
  meta: RuleMeta;
}

export interface FindingGroup {
  key: string;
  app: string;
  check: Check;
  rule: string;
  meta: RuleMeta;
  cases: FailedCase[];
}

const SEV_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** One group per app × check × rule, in a stable order (severity, check, rule, app). */
export function groupFailures(failed: readonly FailedCase[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>();
  for (const f of failed) {
    const key = `${f.app}|${f.check}|${f.rule}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, app: f.app, check: f.check, rule: f.rule, meta: f.meta, cases: [] };
      groups.set(key, g);
    }
    if (SEV_ORDER[f.meta.severity] < SEV_ORDER[g.meta.severity]) g.meta = f.meta;
    g.cases.push(f);
  }
  return [...groups.values()].sort(
    (a, b) =>
      SEV_ORDER[a.meta.severity] - SEV_ORDER[b.meta.severity] ||
      a.check.localeCompare(b.check) ||
      a.rule.localeCompare(b.rule) ||
      a.app.localeCompare(b.app),
  );
}

export function findingFor(g: FindingGroup): Omit<Finding, 'id' | 'track'> {
  const routes = [...new Set(g.cases.map((c) => c.route))].sort();
  const example = g.cases[0]?.detail ?? '';
  const list = routes.slice(0, 12).join(' ');
  const more = routes.length > 12 ? ` (+${routes.length - 12} more)` : '';
  return {
    severity: g.meta.severity,
    category: 'other',
    module: g.app,
    title: `${g.check} ${g.rule}: ${routes.length} screen${routes.length === 1 ? '' : 's'} of ${g.app} fail (${g.meta.wcag})`,
    evidence: `run/results.json cases a11y:${g.app}:<route>:${g.check}:${g.rule}${g.meta.heuristic ? ' (heuristic check)' : ''}; screens: ${list}${more}; example: ${example.slice(0, 300)}`,
    expected: g.meta.expected,
    actual: `${g.cases.length} failing case${g.cases.length === 1 ? '' : 's'}; ${example.slice(0, 200)}`,
    patch: '',
    prc_match: '',
  };
}

export interface RouteRow {
  screen: string;
  app: string;
  route: string;
  actor: string;
  url: string;
  load: string;
  axe: string[];
  keyboard: string[];
  names: string[];
  zoom: string[];
  motion: string[];
  tabStops: number;
  ms: number;
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function routeCsv(rows: readonly RouteRow[]): string {
  const head =
    'screen,app,route,actor,url,load,axe_failed,keyboard_failed,names_failed,zoom_failed,motion_failed,tab_stops,ms';
  const lines = rows.map((r) =>
    [
      r.screen,
      r.app,
      r.route,
      r.actor,
      r.url,
      r.load,
      r.axe.join(' '),
      r.keyboard.join(' '),
      r.names.join(' '),
      r.zoom.join(' '),
      r.motion.join(' '),
      String(r.tabStops),
      String(r.ms),
    ]
      .map(csvCell)
      .join(','),
  );
  return `${[head, ...lines].join('\n')}\n`;
}

export function proposedPendingFixes(
  groups: readonly FindingGroup[],
  ids: readonly string[],
): { $comment: string; cases: Record<string, string> } {
  const cases: Record<string, string> = {};
  groups.forEach((g, i) => {
    const id = ids[i];
    if (!id) return;
    for (const c of g.cases) cases[c.caseId] = id;
  });
  const sorted = Object.fromEntries(Object.entries(cases).sort(([a], [b]) => a.localeCompare(b)));
  return {
    $comment:
      'Cases whose correct-behaviour assertion fails today (program plan D9). Each maps to its finding in the program folder t11-accessibility/findings.csv; patches/<finding id>.patch removes the entries of one finding. Regenerate from proposed-pending-fixes.json of a run (see README).',
    cases: sorted,
  };
}
