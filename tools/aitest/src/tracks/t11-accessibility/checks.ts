/**
 * Pure accessibility checkers (unit-tested). The browser probes in probes.ts
 * collect geometry, styles and the accessibility tree; these functions decide
 * pass or fail, so the decisions are testable without a browser.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// ── Keyboard ───────────────────────────────────────────────────────────────

/** Style values that make focus visible when they change (WCAG 2.4.7). */
export interface FocusStyle {
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  boxShadow: string;
  borderColor: string;
  backgroundColor: string;
  color: string;
  textDecorationLine: string;
}

function hasOutline(s: FocusStyle): boolean {
  return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0;
}

/** True when the focused style differs visibly from the unfocused one. */
export function focusIndicatorVisible(
  base: FocusStyle,
  focused: FocusStyle,
  parentBase?: FocusStyle | null,
  parentFocused?: FocusStyle | null,
): boolean {
  const differs = (a: FocusStyle, b: FocusStyle): boolean =>
    (hasOutline(b) && (!hasOutline(a) || a.outlineColor !== b.outlineColor)) ||
    (a.boxShadow !== b.boxShadow && b.boxShadow !== 'none') ||
    a.borderColor !== b.borderColor ||
    a.backgroundColor !== b.backgroundColor ||
    a.color !== b.color ||
    a.textDecorationLine !== b.textDecorationLine;
  if (differs(base, focused)) return true;
  return !!(parentBase && parentFocused && differs(parentBase, parentFocused));
}

export interface TabStop {
  /** Harness key of the element (data-a11y-k), absent for elements rendered after the scan. */
  k?: string;
  /** Focus left the page (document body or browser UI). */
  body?: boolean;
  desc?: string;
  rect?: Rect;
  landmark?: string;
  /** In or under position: fixed/sticky (document coordinates move with scroll). */
  fixed?: boolean;
  inDialog?: boolean;
}

export interface TabWalk {
  /** Distinct element keys reached, in order. */
  visited: string[];
  /** The walk came back to the start (body reached or the first stop again). */
  completed: boolean;
  /** Focus cycles inside a subset of the page that is not a modal dialog. */
  trap?: { at: string; cycle: string[] };
  /** Focus did not move for `stuckAfter` Tab presses. */
  stuck?: string;
}

/**
 * Interprets a sequence of Tab stops. The walk is complete when focus has
 * left the page and come back to an element already visited (or left twice).
 * A loop that revisits an element before focus leaves the page is a keyboard trap
 * (WCAG 2.1.2), unless every element of the loop is inside a dialog (a modal
 * dialog is meant to hold focus).
 */
export function analyseTabWalk(stops: readonly TabStop[], stuckAfter = 10): TabWalk {
  const visited: string[] = [];
  const index = new Map<string, number>();
  let same = 0;
  // The walk goes on past the end of the page: when the page focused an
  // element on load (autofocus), sequential navigation starts after it, and
  // the elements before it are reached only after focus wraps round.
  let wrapped = false;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (!s) continue;
    if (s.body) {
      if (visited.length === 0) continue;
      if (wrapped) return { visited, completed: true };
      wrapped = true;
      continue;
    }
    const key = s.k ?? `new:${s.desc ?? i}`;
    const prev = stops[i - 1];
    if (prev && !prev.body && (prev.k ?? `new:${prev.desc ?? i - 1}`) === key) {
      same++;
      // Date/time inputs keep focus while Tab walks their segments (datetime-local:
      // dd, mm, yyyy, hh, mm, AM/PM and the picker button = 7 stops).
      if (same >= stuckAfter - 1) return { visited, completed: false, stuck: s.desc ?? key };
      continue;
    }
    same = 0;
    const seenAt = index.get(key);
    if (seenAt !== undefined) {
      if (seenAt === 0 || wrapped) return { visited, completed: true };
      const cycleStops = stops.slice(0, i).filter((x) => !x.body);
      const cycle = visited.slice(seenAt);
      const allInDialog = cycleStops
        .filter((x) => cycle.includes(x.k ?? ''))
        .every((x) => x.inDialog);
      if (allInDialog) return { visited, completed: true };
      return { visited, completed: false, trap: { at: s.desc ?? key, cycle } };
    }
    index.set(key, visited.length);
    visited.push(key);
  }
  return { visited, completed: false };
}

export interface OrderReversal {
  from: string;
  to: string;
  kind: 'up-in-column' | 'backwards-in-row';
}

const overlap = (a0: number, a1: number, b0: number, b1: number): number =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/**
 * Focus-order heuristic (WCAG 2.4.3): within one landmark, consecutive stops
 * should not jump up inside the same column, nor backwards inside the same
 * row (left in LTR, right in RTL). Moving to the top of the next column is
 * normal reading order and is not reported. Stops in fixed/sticky regions are
 * ignored because their document coordinates change with scrolling.
 */
export function focusOrderReversals(
  stops: readonly TabStop[],
  dir: 'ltr' | 'rtl' = 'ltr',
  tol = 4,
): OrderReversal[] {
  const out: OrderReversal[] = [];
  // Focus leaving the page and wrapping to the top is not a reversal:
  // compare only consecutive stops of the same pass.
  let pass = 0;
  const real: Array<TabStop & { pass: number }> = [];
  for (const s of stops) {
    if (s.body) pass++;
    else if (s.rect && !s.fixed && !s.inDialog) real.push({ ...s, pass });
  }
  for (let i = 1; i < real.length; i++) {
    const a = real[i - 1];
    const b = real[i];
    if (!a?.rect || !b?.rect || a.pass !== b.pass || a.landmark !== b.landmark) continue;
    if (a.k !== undefined && a.k === b.k) continue;
    const ra = a.rect;
    const rb = b.rect;
    const vOverlap = overlap(ra.y, ra.y + ra.h, rb.y, rb.y + rb.h);
    const hOverlap = overlap(ra.x, ra.x + ra.w, rb.x, rb.x + rb.w);
    const sameRow = vOverlap > 0.5 * Math.min(ra.h, rb.h);
    if (sameRow) {
      const backwards = dir === 'ltr' ? rb.x + rb.w <= ra.x - tol : rb.x >= ra.x + ra.w + tol;
      if (backwards) out.push({ from: a.desc ?? '', to: b.desc ?? '', kind: 'backwards-in-row' });
      continue;
    }
    if (hOverlap > 0 && rb.y + rb.h <= ra.y - tol) {
      out.push({ from: a.desc ?? '', to: b.desc ?? '', kind: 'up-in-column' });
    }
  }
  return out;
}

// ── Names, landmarks, headings (Chrome accessibility tree) ────────────────

export interface AxNodeLite {
  role: string;
  name: string;
  ignored: boolean;
  level?: number;
  desc?: string;
}

export const NAMED_CONTROL_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'treeitem',
]);

export interface NamesResult {
  unnamedControls: AxNodeLite[];
  unnamedImages: AxNodeLite[];
  mainCount: number;
  navCount: number;
  h1Count: number;
}

export function analyseNames(nodes: readonly AxNodeLite[]): NamesResult {
  const live = nodes.filter((n) => !n.ignored);
  const blank = (n: AxNodeLite) => n.name.trim() === '';
  return {
    unnamedControls: live.filter((n) => NAMED_CONTROL_ROLES.has(n.role) && blank(n)),
    unnamedImages: live.filter((n) => (n.role === 'image' || n.role === 'img') && blank(n)),
    mainCount: live.filter((n) => n.role === 'main').length,
    navCount: live.filter((n) => n.role === 'navigation').length,
    h1Count: live.filter((n) => n.role === 'heading' && n.level === 1).length,
  };
}

// ── Zoom / reflow ──────────────────────────────────────────────────────────

/** Horizontal document overflow in CSS px (WCAG 1.4.10 at 200 % zoom). */
export function reflowOverflow(m: { scrollWidth: number; clientWidth: number }): number {
  return Math.max(0, m.scrollWidth - m.clientWidth);
}

export interface BoxMetrics {
  desc: string;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  overflowX: string;
  overflowY: string;
  hasTitle: boolean;
}

/** Text cut off by its own box (overflow hidden/clip) with no title to recover it. */
export function isClipped(b: BoxMetrics, tol = 2): boolean {
  if (b.hasTitle) return false;
  const hides = (o: string) => o === 'hidden' || o === 'clip';
  const x = hides(b.overflowX) && b.scrollWidth > b.clientWidth + tol && b.clientWidth > 0;
  const y = hides(b.overflowY) && b.scrollHeight > b.clientHeight + tol && b.clientHeight > 0;
  return x || y;
}

/** Visible control outside the viewport, not inside a horizontal scroller. */
export function offscreen(r: Rect, viewportWidth: number, inScroller: boolean, tol = 1): boolean {
  if (inScroller || r.w <= 1 || r.h <= 1) return false;
  return r.x + r.w > viewportWidth + tol || r.x < -tol;
}

// ── Motion ─────────────────────────────────────────────────────────────────

/** Parses a CSS time list ("0.3s, 150ms") and returns the longest, in seconds. */
export function maxCssTimeSeconds(list: string): number {
  let max = 0;
  for (const part of list.split(',')) {
    const t = part.trim();
    const m = /^(-?[\d.]+)(ms|s)$/.exec(t);
    if (!m) continue;
    const v = parseFloat(m[1] ?? '0') / (m[2] === 'ms' ? 1000 : 1);
    if (v > max) max = v;
  }
  return max;
}

export interface RunningAnimation {
  desc: string;
  name: string;
  /** Single-iteration duration in ms. */
  durationMs: number;
  iterations: number | null;
  playState: string;
}

/**
 * Animations still running after load while the user asked for reduced
 * motion: anything longer than 0.1 s per iteration (WCAG 2.3.3, and 2.2.2 for
 * auto-playing movement over 5 s).
 */
export function motionViolations(
  anims: readonly RunningAnimation[],
  maxMs = 100,
): RunningAnimation[] {
  return anims.filter((a) => a.playState === 'running' && a.durationMs > maxMs);
}

// ── Indian-language rendering ───────────────────────────────────────────────

export const SCRIPT_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  hi: [0x0900, 0x097f],
  mr: [0x0900, 0x097f],
  bn: [0x0980, 0x09ff],
  gu: [0x0a80, 0x0aff],
  ta: [0x0b80, 0x0bff],
  te: [0x0c00, 0x0c7f],
  kn: [0x0c80, 0x0cff],
  ar: [0x0600, 0x06ff],
};

export function scriptCharCount(text: string, locale: string): number {
  const r = SCRIPT_RANGES[locale];
  if (!r) return 0;
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= r[0] && cp <= r[1]) n++;
  }
  return n;
}

export interface PlatformFontUse {
  familyName: string;
  glyphCount: number;
}

/**
 * A text node with script characters renders without tofu when at least one
 * font that supports the script drew glyphs for it (CSS.getPlatformFontsForNode).
 */
export function glyphsRendered(
  fonts: readonly PlatformFontUse[],
  capableFamilies: ReadonlySet<string>,
): boolean {
  return fonts.some((f) => f.glyphCount > 0 && capableFamilies.has(f.familyName));
}

// ── Load classification ───────────────────────────────────────────────────

export type LoadClass = 'ok' | 'login-redirect' | 'server-error' | 'not-found' | 'access-denied';

export function classifyLoad(o: {
  status: number;
  finalPath: string;
  signedIn: boolean;
  requestedPath: string;
  text: string;
}): LoadClass {
  if (o.status >= 500 || o.status === 0) return 'server-error';
  if (
    o.signedIn &&
    /^\/(login|signin|sign-in)(\/|$)/.test(o.finalPath) &&
    !/^\/(login|signin|sign-in)(\/|$)/.test(o.requestedPath)
  )
    return 'login-redirect';
  if (o.status === 404 || /\b(page not found|404)\b/i.test(o.text.slice(0, 400)))
    return 'not-found';
  if (
    /access denied|you do not have (access|permission)|not authori[sz]ed/i.test(
      o.text.slice(0, 2000),
    )
  )
    return 'access-denied';
  if (/application error|something went wrong|internal server error/i.test(o.text.slice(0, 800)))
    return 'server-error';
  return 'ok';
}
