/**
 * t11 accessibility on all screens (node runner, started by
 * `aitest run t11-accessibility`).
 *
 * For each of the manual's 285 screens (254 page routes of the six Next apps,
 * 31 mobile screens) as the role the manual names:
 *   - desktop pass (1440×900): axe-core (WCAG 2.0/2.1/2.2 A+AA tags, colour
 *     contrast included), names/landmarks/headings from Chrome's
 *     accessibility tree, keyboard walk (reachability, trap, focus visible,
 *     focus order, skip link, dialog Escape/focus return);
 *   - zoom pass (640×400 CSS px at device scale 2 = 1280×800 at 200 %,
 *     prefers-reduced-motion: reduce): reflow, off-screen controls, clipped
 *     text, running animations, auto-playing media;
 *   - Indian-language pass on 15 key screens × hi, mr, ta, te, bn, gu, kn, ar:
 *     lang/dir, translated text present, glyphs drawn by a font that has
 *     them (CSS.getPlatformFontsForNode), clipped text, RTL navigation side.
 * Mobile screens are skipped with the reason when no Flutter toolchain or
 * Android emulator exists on the host.
 *
 * Outputs in AITEST_OUT_DIR: results.json/md, findings.csv,
 * a11y-by-route.csv, a11y-details.json, screen-plan.json, fonts.json,
 * proposed-pending-fixes.json.
 *
 * A node script driving the Playwright library (not a Playwright test file):
 * Playwright's test loader cannot load the workspace TS package the
 * foundation imports (see t12 README). Env: AITEST_T11_SCREENS=<regex on
 * app:route> limits the screens, AITEST_T11_WORKERS (default 2),
 * AITEST_T11_INDIC=0 skips the language pass.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import AxeBuilder from '@axe-core/playwright';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

import {
  FindingsWriter,
  fixtureId,
  listWebRoutes,
  loadPendingFixes,
  loadStackContext,
  resolveWebRoute,
  ResultsRecorder,
  TENANTS,
  type Principal,
  type StackContext,
  type WebApp,
} from '../../foundation/index.js';

import {
  analyseNames,
  analyseTabWalk,
  classifyLoad,
  focusIndicatorVisible,
  focusOrderReversals,
  glyphsRendered,
  isClipped,
  motionViolations,
  offscreen,
  reflowOverflow,
  scriptCharCount,
  SCRIPT_RANGES,
  type AxNodeLite,
  type BoxMetrics,
  type FocusStyle,
  type PlatformFontUse,
  type Rect,
  type RunningAnimation,
  type TabStop,
} from './checks.js';
import { loadScreensDoc } from './extract-screens.js';
import { fontCoverage, missingLocales } from './fonts.js';
import {
  DIALOG_STATE,
  DIALOG_TRIGGER,
  KEYBOARD_PREP,
  KEYBOARD_UNREACHED,
  MARK_SCRIPT_TEXT,
  MOTION,
  REFLOW,
  script,
  SKIP_TARGET,
  TAB_STEP,
} from './probes.js';
import {
  axeRuleMeta,
  findingFor,
  groupFailures,
  proposedPendingFixes,
  routeCsv,
  RULES,
  type Check,
  type FailedCase,
  type RouteRow,
  type RuleMeta,
} from './report.js';
import {
  actorLabel,
  API_ID_PROBES,
  FIXED_PARAMS,
  FIXTURE_PARAM_TABLES,
  firstIdOf,
  idOf,
  INDIC_LOCALES,
  INDIC_SCREENS,
  planScreens,
  SCREEN_QUERY,
  type Actor,
  type PlannedScreen,
} from './screens.js';

const UNIT = 't11-accessibility';
/** Screens whose content is the access-denied message itself. */
const PERMISSION_PAGES: ReadonlySet<string> = new Set(['admin-console:/forbidden']);
/** Roles tried in order when a screen denies the manual role (health screens need health_admin). */
const FALLBACK_ROLES = ['admin', 'health_admin', 'super-admin'];
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] as const;
const TAB_CAP = 250;
const trackDir = dirname(fileURLToPath(import.meta.url));

interface Recorder {
  rec: ResultsRecorder;
  failed: FailedCase[];
  details: Record<string, Record<string, string>>;
}

function record(
  r: Recorder,
  s: { app: string; route: string },
  check: Check,
  rule: string,
  ok: boolean | 'skip',
  o: { detail?: string; reason?: string; meta?: RuleMeta; suffix?: string } = {},
): boolean {
  const caseRule = o.suffix ? `${o.suffix}:${rule}` : rule;
  const caseId = `a11y:${s.app}:${s.route}:${check}:${caseRule}`;
  r.rec.record(caseId, ok, {
    ...(ok === 'skip' ? { reason: o.reason ?? 'not applicable' } : {}),
    ...(o.detail ? { detail: o.detail.slice(0, 400) } : {}),
  });
  if (ok === false) {
    const meta = o.meta ?? RULES[`${check}:${rule}`];
    if (!meta) throw new Error(`no rule metadata for ${check}:${rule}`);
    r.failed.push({
      caseId,
      app: s.app,
      route: s.route,
      check,
      rule,
      detail: o.detail ?? '',
      meta,
    });
    const key = `${s.app}:${s.route}`;
    (r.details[key] ??= {})[`${check}:${caseRule}`] = o.detail ?? '';
  }
  return ok === true;
}

// ── Sessions and URLs ─────────────────────────────────────────────────────

function sessionToken(ctx: StackContext, actor: Actor, cache: Map<string, string>): string | null {
  if (actor.kind !== 'tenant' && actor.kind !== 'platform') return null;
  const key = actorLabel(actor);
  const hit = cache.get(key);
  if (hit) return hit;
  const p: Principal =
    actor.kind === 'platform'
      ? ctx.tokens.principal(actor.role, 'platform')
      : ctx.tokens.principal(actor.role, 'S', { institutions: 'all' });
  const token = ctx.tokens.mint(p);
  cache.set(key, token);
  return token;
}

async function addSession(
  context: BrowserContext,
  app: WebApp,
  base: string,
  token: string | null,
  extra: Array<{ name: string; value: string }> = [],
): Promise<void> {
  const cookies: Array<{ name: string; value: string; url: string }> = extra.map((c) => ({
    ...c,
    url: base,
  }));
  if (token) {
    const prefix = app === 'admin-console' ? 'admin_' : '';
    cookies.push({ name: `${prefix}access_token`, value: token, url: base });
    cookies.push({ name: `${prefix}refresh_token`, value: token, url: base });
  }
  if (cookies.length) await context.addCookies(cookies);
}

/** Resolves (or, on the throwaway stack, creates) the records API_ID_PROBES name. */
async function probeIds(
  ctx: StackContext,
): Promise<{ ids: Record<string, string>; notes: Record<string, string> }> {
  const ids: Record<string, string> = {};
  const notes: Record<string, string> = {};
  const admin = ctx.tokens.principal('admin', 'S', { institutions: 'all' });
  const platform = ctx.tokens.principal('platform_admin', 'platform');
  for (const [screen, probe] of Object.entries(API_ID_PROBES)) {
    try {
      const api = ctx.api().as(probe.as === 'platform' ? platform : admin);
      const headers: Record<string, string> =
        probe.as === 'platform' ? { 'x-tenant-id': 'platform', 'x-platform-admin': 'true' } : {};
      const res = await api.get(probe.path, { headers });
      let id = res.status === 200 ? firstIdOf(res.json) : undefined;
      if (!id && res.status === 200 && probe.create) {
        const made = await api.post(probe.path, probe.create, { headers });
        id = made.status < 300 ? idOf(made.json) : undefined;
        if (!id) notes[screen] = `POST ${probe.path} HTTP ${made.status}`;
      }
      if (screen === 'admin-console:/tenants/[id]') id ??= TENANTS.S.id;
      if (id) ids[screen] = id;
      else
        notes[screen] ??=
          `GET ${probe.path} HTTP ${res.status}${res.status === 401 ? ' (the gateway refuses platform-tenant tokens, AIT-T01-001)' : ', no record'}`;
    } catch (err) {
      notes[screen] = `GET ${probe.path} failed: ${(err as Error).message.slice(0, 80)}`;
    }
  }
  return { ids, notes };
}

interface ResolvedScreen extends PlannedScreen {
  url?: string;
  unresolved: string[];
  /** Why a run-time id probe found no record. */
  note?: string;
}

function resolveScreens(
  ctx: StackContext,
  screens: readonly PlannedScreen[],
  probed: { ids: Record<string, string>; notes: Record<string, string> },
): ResolvedScreen[] {
  return screens.map((s) => {
    if (!s.webRoute) return { ...s, unresolved: [] };
    const overrides: Record<string, string> = { ...(FIXED_PARAMS[s.id] ?? {}) };
    const table = FIXTURE_PARAM_TABLES[s.id];
    if (table) {
      const id = fixtureId(ctx.fixtures, table, 'S');
      if (id) overrides['id'] = id;
    }
    const probe = API_ID_PROBES[s.id];
    const probedId = probed.ids[s.id];
    if (probe && probedId) overrides[probe.param] = probedId;
    const { url, unresolved } = resolveWebRoute(s.webRoute, ctx.fixtures, 'S', overrides);
    const q = SCREEN_QUERY[s.id];
    const note = probed.notes[s.id];
    return { ...s, url: q ? `${url}?${q}` : url, unresolved, ...(note ? { note } : {}) };
  });
}

// ── Page helpers ───────────────────────────────────────────────────────────

/** Evaluates a probe source string; the probe's documented result type is asserted here. */
async function evalIn<T>(page: Page, src: string): Promise<T> {
  const v: unknown = await page.evaluate(src);
  return v as T;
}

async function settle(page: Page, extraMs = 800): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(extraMs);
}

async function open(
  page: Page,
  url: string,
): Promise<{ status: number; finalPath: string; text: string }> {
  let status = 0;
  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    status = res?.status() ?? 0;
  } catch {
    status = 0;
  }
  await settle(page);
  const text = await page
    .evaluate('document.body ? document.body.innerText : ""')
    .then((t) => String(t))
    .catch(() => '');
  return { status, finalPath: new URL(page.url()).pathname, text };
}

interface AxRawNode {
  role?: { value?: string };
  name?: { value?: string };
  ignored?: boolean;
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

async function axTree(page: Page): Promise<Array<AxNodeLite & { backend?: number }>> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: AxRawNode[] };
    return nodes.map((n) => {
      const level = n.properties?.find((p) => p.name === 'level')?.value?.value;
      return {
        role: n.role?.value ?? '',
        name: String(n.name?.value ?? ''),
        ignored: !!n.ignored,
        ...(typeof level === 'number' ? { level } : {}),
        ...(n.backendDOMNodeId ? { backend: n.backendDOMNodeId } : {}),
      };
    });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function describeBackend(page: Page, ids: number[]): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  const out: string[] = [];
  try {
    for (const backendNodeId of ids.slice(0, 5)) {
      try {
        const { node } = (await cdp.send('DOM.describeNode', { backendNodeId })) as {
          node: { nodeName: string; attributes?: string[] };
        };
        const a = node.attributes ?? [];
        const attrs: string[] = [];
        for (let i = 0; i < a.length; i += 2) {
          if (['id', 'class', 'href', 'type', 'name', 'data-testid'].includes(a[i] ?? ''))
            attrs.push(`${a[i] ?? ''}="${(a[i + 1] ?? '').slice(0, 50)}"`);
        }
        out.push(`<${node.nodeName.toLowerCase()} ${attrs.join(' ')}>`);
      } catch {
        out.push(`backend node ${backendNodeId}`);
      }
    }
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  return out;
}

async function platformFonts(page: Page): Promise<PlatformFontUse[][]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = (await cdp.send('DOM.getDocument', { depth: 0 })) as {
      root: { nodeId: number };
    };
    const { nodeIds } = (await cdp.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector: '[data-a11y-script]',
    })) as { nodeIds: number[] };
    const out: PlatformFontUse[][] = [];
    for (const nodeId of nodeIds) {
      const { fonts } = (await cdp.send('CSS.getPlatformFontsForNode', { nodeId })) as {
        fonts: PlatformFontUse[];
      };
      out.push(fonts);
    }
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

// ── Checks per screen ──────────────────────────────────────────────────────

interface StepStop extends TabStop {
  owner?: string;
  style?: FocusStyle;
  parentStyle?: FocusStyle | null;
  base?: FocusStyle | null;
  parentBase?: FocusStyle | null;
  href?: string | null;
  text?: string;
}

async function axeCheck(r: Recorder, s: ResolvedScreen, page: Page, row: RouteRow): Promise<void> {
  const res = await new AxeBuilder({ page }).withTags([...AXE_TAGS]).analyze();
  // A rule can pass on some nodes and fail on others; it is one case, failed.
  const violated = new Set(res.violations.map((v) => v.id));
  for (const p of res.passes) if (!violated.has(p.id)) record(r, s, 'axe', p.id, true);
  for (const v of res.violations) {
    const first = v.nodes[0]?.target?.join(' > ') ?? '';
    const summary = v.nodes[0]?.failureSummary?.replace(/\s+/g, ' ').slice(0, 160) ?? '';
    record(r, s, 'axe', v.id, false, {
      meta: axeRuleMeta(v.id, v.impact, v.help),
      detail: `${v.impact ?? ''} ${v.help}; ${v.nodes.length} node(s); first: ${first}; ${summary}`,
    });
    row.axe.push(v.id);
  }
}

async function namesCheck(
  r: Recorder,
  s: ResolvedScreen,
  page: Page,
  row: RouteRow,
): Promise<{ mainCount: number }> {
  const nodes = await axTree(page);
  const n = analyseNames(nodes);
  const fail = (rule: string, detail: string) => {
    record(r, s, 'names', rule, false, { detail });
    row.names.push(rule);
  };
  const ctl = n.unnamedControls as Array<AxNodeLite & { backend?: number }>;
  if (ctl.length === 0) record(r, s, 'names', 'control-name', true);
  else {
    const where = await describeBackend(page, ctl.map((c) => c.backend ?? 0).filter(Boolean));
    fail(
      'control-name',
      `${ctl.length} unnamed: ${ctl
        .map((c) => c.role)
        .slice(0, 5)
        .join(', ')}; ${where.join(' ')}`,
    );
  }
  const img = n.unnamedImages as Array<AxNodeLite & { backend?: number }>;
  if (img.length === 0) record(r, s, 'names', 'image-name', true);
  else {
    const where = await describeBackend(page, img.map((c) => c.backend ?? 0).filter(Boolean));
    fail('image-name', `${img.length} unnamed image(s): ${where.join(' ')}`);
  }
  if (n.mainCount === 1) record(r, s, 'names', 'landmark-main', true);
  else fail('landmark-main', `${n.mainCount} main landmarks`);
  // Sign-in interstitials (two-step enrolment) have no app shell by design.
  const interstitial = s.manual?.role.startsWith('any signed-in user') ?? false;
  if ((s.actor.kind === 'tenant' || s.actor.kind === 'platform') && !interstitial) {
    if (n.navCount >= 1) record(r, s, 'names', 'landmark-nav', true);
    else fail('landmark-nav', 'no navigation landmark on a signed-in screen');
  }
  if (n.h1Count >= 1) record(r, s, 'names', 'heading-h1', true);
  else fail('heading-h1', 'no level-1 heading');
  return { mainCount: n.mainCount };
}

async function keyboardCheck(
  r: Recorder,
  s: ResolvedScreen,
  page: Page,
  row: RouteRow,
  mainCount: number,
): Promise<void> {
  const fail = (rule: string, detail: string) => {
    record(r, s, 'keyboard', rule, false, { detail });
    row.keyboard.push(rule);
  };
  const cands = await evalIn<Array<{ k: string; desc: string }>>(page, script(KEYBOARD_PREP));
  if (cands.length === 0) {
    for (const rule of ['reachable', 'no-trap', 'focus-visible', 'focus-order'])
      record(r, s, 'keyboard', rule, 'skip', { reason: 'the screen has no focusable element' });
    return;
  }
  const stops: StepStop[] = [];
  for (let i = 0; i < TAB_CAP; i++) {
    await page.keyboard.press('Tab');
    const st = await evalIn<StepStop>(page, script(TAB_STEP)).catch((): StepStop => ({
      body: true,
    }));
    if (st.desc?.startsWith('iframe')) st.k = `${st.k ?? 'iframe'}:${i}`;
    stops.push(st);
    const w = analyseTabWalk(stops);
    if (w.completed || w.trap || w.stuck) break;
  }
  row.tabStops = stops.length;
  const walk = analyseTabWalk(stops);
  if (walk.trap || walk.stuck) {
    fail(
      'no-trap',
      walk.trap
        ? `focus loops at ${walk.trap.at} (${walk.trap.cycle.length} elements) before leaving the page`
        : `focus stays on ${walk.stuck ?? ''}`,
    );
  } else record(r, s, 'keyboard', 'no-trap', true);
  const last = [...stops].reverse().find((x) => !x.body && x.k && !x.k.includes(':'))?.k ?? null;
  const unreached = await evalIn<string[]>(
    page,
    script(KEYBOARD_UNREACHED, {
      visited: [...walk.visited, ...stops.flatMap((x) => (x.owner ? [x.owner] : []))],
      last,
      completed: walk.completed,
    }),
  );
  if (unreached.length === 0) record(r, s, 'keyboard', 'reachable', true);
  else
    fail(
      'reachable',
      `${unreached.length} not reached by Tab: ${unreached.slice(0, 5).join(' | ')}`,
    );
  const invisible = new Set<string>();
  const judged = new Set<string>();
  for (const st of stops) {
    if (!st.base || !st.style || !st.k) continue;
    // Only the element's first focus: later Tabs inside a date/time input
    // move through its browser-drawn segments and picker button.
    if (judged.has(st.k)) continue;
    judged.add(st.k);
    if (!focusIndicatorVisible(st.base, st.style, st.parentBase, st.parentStyle))
      invisible.add(st.desc ?? '');
  }
  if (invisible.size === 0) record(r, s, 'keyboard', 'focus-visible', true);
  else
    fail(
      'focus-visible',
      `${invisible.size} element(s) without a visible focus change: ${[...invisible].slice(0, 5).join(' | ')}`,
    );
  const dir =
    (await evalIn<string>(page, 'document.documentElement.dir || "ltr"')) === 'rtl' ? 'rtl' : 'ltr';
  const rev = focusOrderReversals(stops, dir);
  if (rev.length === 0) record(r, s, 'keyboard', 'focus-order', true);
  else
    fail(
      'focus-order',
      `${rev.length} reversal(s): ${rev
        .slice(0, 3)
        .map((x) => `${x.kind} ${x.from} -> ${x.to}`)
        .join(' | ')}`,
    );

  // Skip link: among the first three stops.
  const skip = stops
    .slice(0, 3)
    .find(
      (x) =>
        x.href?.startsWith('#') &&
        x.href.length > 1 &&
        /skip/i.test(`${x.text ?? ''} ${x.desc ?? ''}`),
    );
  if (skip?.k) {
    await page.evaluate(`document.querySelector('[data-a11y-k="${skip.k}"]').focus()`);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    type SkipState = { exists: boolean; focusInside: boolean };
    let t = await evalIn<SkipState>(page, script(SKIP_TARGET, skip.href));
    // A target without tabindex keeps focus on the link but moves the
    // sequential-navigation start: the next Tab must land inside the target.
    if (t.exists && !t.focusInside) {
      await page.keyboard.press('Tab');
      t = await evalIn<SkipState>(page, script(SKIP_TARGET, skip.href));
    }
    if (t.exists && t.focusInside) record(r, s, 'keyboard', 'skip-link', true);
    else
      fail(
        'skip-link',
        `skip link ${skip.desc ?? ''}: ${t.exists ? 'Enter then Tab does not move focus into the target' : 'target missing'}`,
      );
  } else if (mainCount >= 1) record(r, s, 'keyboard', 'skip-link', true);
  else fail('skip-link', 'no skip link and no main landmark');

  // Dialog: open with Enter, Escape closes, focus returns.
  const trigger = await evalIn<string | null>(page, script(DIALOG_TRIGGER));
  if (!trigger) return;
  const before = page.url();
  await page.evaluate(`document.querySelector('[data-a11y-dialog-trigger]').focus()`);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  if (page.url() !== before) return;
  type DialogState = { open: boolean; focusInside: boolean; focusOnTrigger: boolean };
  const opened = await evalIn<DialogState>(page, script(DIALOG_STATE));
  if (!opened.open) {
    fail('dialog-focus-in', `Enter on ${trigger} did not open its dialog`);
    return;
  }
  if (opened.focusInside) record(r, s, 'keyboard', 'dialog-focus-in', true);
  else fail('dialog-focus-in', `focus stays outside the dialog opened by ${trigger}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  const closed = await evalIn<DialogState>(page, script(DIALOG_STATE));
  if (!closed.open) {
    record(r, s, 'keyboard', 'dialog-escape', true);
    if (closed.focusOnTrigger) record(r, s, 'keyboard', 'dialog-focus-return', true);
    else fail('dialog-focus-return', `focus not returned to ${trigger}`);
  } else fail('dialog-escape', `Escape does not close the dialog of ${trigger}`);
}

interface ReflowOut {
  scrollWidth: number;
  clientWidth: number;
  viewportWidth: number;
  boxes: BoxMetrics[];
  controls: Array<{ desc: string; rect: Rect; inScroller: boolean }>;
}

function clippedOf(m: ReflowOut): string[] {
  return [...new Set(m.boxes.filter((b) => isClipped(b)).map((b) => b.desc))];
}

async function zoomMotionCheck(
  r: Recorder,
  s: ResolvedScreen,
  page: Page,
  row: RouteRow,
): Promise<void> {
  const m = await evalIn<ReflowOut>(page, script(REFLOW));
  const over = reflowOverflow(m);
  const fail = (check: 'zoom' | 'motion', rule: string, detail: string) => {
    record(r, s, check, rule, false, { detail });
    row[check].push(rule);
  };
  if (over <= 1) record(r, s, 'zoom', 'reflow', true);
  else fail('zoom', 'reflow', `document is ${over}px wider than the 640px viewport`);
  const off = m.controls.filter((c) => offscreen(c.rect, m.viewportWidth, c.inScroller));
  if (off.length === 0) record(r, s, 'zoom', 'content-offscreen', true);
  else
    fail(
      'zoom',
      'content-offscreen',
      `${off.length} control(s) outside the viewport: ${off
        .slice(0, 5)
        .map((c) => c.desc)
        .join(' | ')}`,
    );
  const clipped = clippedOf(m);
  if (clipped.length === 0) record(r, s, 'zoom', 'text-clipped', true);
  else
    fail('zoom', 'text-clipped', `${clipped.length} clipped: ${clipped.slice(0, 5).join(' | ')}`);
  const mo = await evalIn<{ anims: RunningAnimation[]; media: string[] }>(page, script(MOTION));
  const moving = motionViolations(mo.anims);
  if (moving.length === 0) record(r, s, 'motion', 'reduced-motion', true);
  else
    fail(
      'motion',
      'reduced-motion',
      `${moving.length} running: ${moving
        .slice(0, 4)
        .map(
          (a) =>
            `${a.name} ${Math.round(a.durationMs)}ms${a.iterations === null ? ' infinite' : ''} on ${a.desc}`,
        )
        .join(' | ')}`,
    );
  if (mo.media.length === 0) record(r, s, 'motion', 'autoplay', true);
  else fail('motion', 'autoplay', mo.media.slice(0, 5).join(' | '));
}

async function checkScreen(
  ctx: StackContext,
  browser: Browser,
  r: Recorder,
  s: ResolvedScreen,
  tokens: Map<string, string>,
  rows: RouteRow[],
  /** Roles already denied (the manual role first); this call checks as the next FALLBACK_ROLES role. */
  fallback?: string[],
): Promise<boolean> {
  const app = s.app as WebApp;
  const started = Date.now();
  const base = ctx.webUrl(app).replace(/\/$/, '');
  const url = `${base}${s.url ?? s.route}`;
  const row: RouteRow = {
    screen: s.id,
    app: s.app,
    route: s.route,
    actor: fallback
      ? `${actorLabel(s.actor)} (denied: ${fallback.join(' ')})`
      : actorLabel(s.actor),
    url: s.url ?? '',
    load: '',
    axe: [],
    keyboard: [],
    names: [],
    zoom: [],
    motion: [],
    tabStops: 0,
    ms: 0,
  };
  rows.push(row);
  const token = sessionToken(ctx, s.actor, tokens);
  const skipAll = (reason: string) => {
    for (const check of ['axe', 'names', 'keyboard', 'zoom', 'motion'] as const)
      record(r, s, check, 'all', 'skip', { reason });
  };
  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    bypassCSP: true,
    locale: 'en-IN',
  });
  desktop.setDefaultTimeout(15_000);
  let loaded = false;
  try {
    await addSession(desktop, app, base, token);
    const page = await desktop.newPage();
    const o = await open(page, url);
    const cls = classifyLoad({
      status: o.status,
      finalPath: o.finalPath,
      requestedPath: new URL(url).pathname,
      signedIn: !!token,
      text: o.text,
    });
    row.load = `${cls} ${o.status} ${o.finalPath}`;
    if (cls === 'not-found' && s.webRoute?.dynamic.length) {
      record(r, s, 'load', 'renders', 'skip', {
        reason: `fixture record not found (${s.url ?? s.route})`,
      });
      skipAll('the screen did not render its record');
      return false;
    }
    const permissionPage = cls === 'access-denied' && PERMISSION_PAGES.has(s.id);
    if (cls === 'access-denied' && !permissionPage) {
      // Access is t01's subject; check the screen's accessibility as the
      // tenant admin instead and record which role was used.
      const tried = [...(fallback ?? []), actorLabel(s.actor)];
      const next = FALLBACK_ROLES.find((role) => !tried.includes(role));
      if (s.actor.kind === 'tenant' && next) {
        await desktop.close();
        rows.pop();
        const as = { ...s, actor: { kind: 'tenant', role: next } as Actor };
        process.stdout.write(`[t11] ${s.id} denies ${actorLabel(s.actor)}; checking as ${next}\n`);
        return checkScreen(ctx, browser, r, as, tokens, rows, tried);
      }
      record(r, s, 'load', 'renders', 'skip', {
        reason: `the screen denies ${actorLabel(s.actor)}${fallback ? ` and ${fallback.join(', ')}` : ''} (t01 covers access)`,
      });
      skipAll('access denied for the manual role');
      return false;
    }
    if (cls !== 'ok' && cls !== 'not-found' && !permissionPage) {
      record(r, s, 'load', 'renders', false, {
        detail: `${cls}: HTTP ${o.status}, ended at ${o.finalPath}`,
      });
      skipAll(`the screen did not render (${cls})`);
      return false;
    }
    record(r, s, 'load', 'renders', true, {
      detail: `${o.status} ${o.finalPath}${fallback ? `; checked as ${actorLabel(s.actor)}, denied: ${fallback.join(', ')}` : ''}`,
    });
    loaded = true;
    await axeCheck(r, s, page, row);
    const { mainCount } = await namesCheck(r, s, page, row);
    await keyboardCheck(r, s, page, row, mainCount);
  } catch (err) {
    process.stdout.write(
      `[t11] ${s.id} desktop pass error: ${(err as Error).message.slice(0, 200)}\n`,
    );
  } finally {
    await desktop.close();
  }
  if (!loaded) return false;
  const zoom = await browser.newContext({
    viewport: { width: 640, height: 400 },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
    bypassCSP: true,
    locale: 'en-IN',
  });
  zoom.setDefaultTimeout(15_000);
  try {
    await addSession(zoom, app, base, token);
    const page = await zoom.newPage();
    await open(page, url);
    await page.waitForTimeout(1_000);
    await zoomMotionCheck(r, s, page, row);
  } catch (err) {
    process.stdout.write(
      `[t11] ${s.id} zoom pass error: ${(err as Error).message.slice(0, 200)}\n`,
    );
  } finally {
    await zoom.close();
  }
  row.ms = Date.now() - started;
  return true;
}

async function indicCheck(
  ctx: StackContext,
  browser: Browser,
  r: Recorder,
  s: ResolvedScreen,
  locale: (typeof INDIC_LOCALES)[number],
  capable: ReadonlySet<string>,
  tokens: Map<string, string>,
): Promise<boolean> {
  const app = s.app as WebApp;
  const base = ctx.webUrl(app).replace(/\/$/, '');
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    bypassCSP: true,
    locale,
  });
  context.setDefaultTimeout(15_000);
  const sx = { app: s.app, route: s.route };
  try {
    await addSession(context, app, base, sessionToken(ctx, s.actor, tokens), [
      { name: 'locale', value: locale },
    ]);
    const page = await context.newPage();
    await open(page, `${base}${s.url ?? s.route}`);
    const range = SCRIPT_RANGES[locale] ?? [0, 0];
    type Marked = {
      marked: number;
      text: string;
      lang: string;
      dir: string;
      viewportWidth: number;
      nav: { x: number; w: number } | null;
    };
    const read = () =>
      evalIn<Marked>(page, script(MARK_SCRIPT_TEXT, { lo: range[0], hi: range[1] }));
    let m = await read();
    // A slow render (busy host) can show the shell before the translated
    // content: read again twice before judging the screen untranslated.
    for (let i = 0; i < 2 && scriptCharCount(m.text, locale) < 20; i++) {
      await page.waitForTimeout(3_000);
      m = await read();
    }
    const o = { suffix: locale };
    const want = locale === 'ar' ? 'rtl' : 'ltr';
    record(r, sx, 'indic', 'lang', m.lang.toLowerCase().startsWith(locale), {
      ...o,
      detail: `${locale}: html lang="${m.lang}"`,
    });
    record(r, sx, 'indic', 'dir', m.dir === want, {
      ...o,
      detail: `${locale}: html dir="${m.dir}", want ${want}`,
    });
    const chars = scriptCharCount(m.text, locale);
    record(r, sx, 'indic', 'script-present', chars >= 20, {
      ...o,
      detail: `${locale}: ${chars} characters in the script on the screen`,
    });
    if (m.marked === 0) {
      record(r, sx, 'indic', 'glyphs', 'skip', {
        ...o,
        reason: 'no text in the script on the screen',
      });
    } else {
      const fonts = await platformFonts(page);
      const bad = fonts.filter((f) => !glyphsRendered(f, capable));
      const used = [...new Set(fonts.flat().map((x) => x.familyName))].join(', ');
      record(r, sx, 'indic', 'glyphs', bad.length === 0, {
        ...o,
        detail: `${locale}: ${bad.length}/${fonts.length} sampled nodes drawn without a ${locale} font; fonts used: ${used}`,
      });
    }
    const reflow = await evalIn<ReflowOut>(page, script(REFLOW));
    const clipped = clippedOf(reflow);
    record(r, sx, 'indic', 'text-clipped', clipped.length === 0, {
      ...o,
      detail: `${locale}: ${clipped.length} clipped: ${clipped.slice(0, 4).join(' | ')}`,
    });
    if (locale === 'ar') {
      if (m.nav && m.nav.w < 0.5 * m.viewportWidth) {
        const centre = m.nav.x + m.nav.w / 2;
        record(r, sx, 'indic', 'rtl-layout', centre > m.viewportWidth / 2, {
          ...o,
          detail: `ar: navigation centre at ${Math.round(centre)}px of ${m.viewportWidth}px`,
        });
      } else
        record(r, sx, 'indic', 'rtl-layout', 'skip', {
          ...o,
          reason: 'no side navigation on the screen',
        });
    }
    return true;
  } catch (err) {
    process.stdout.write(
      `[t11] ${s.id} ${locale} error: ${(err as Error).message.slice(0, 200)}\n`,
    );
    return false;
  } finally {
    await context.close();
  }
}

async function pool<T>(items: readonly T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, n) }, async () => {
      while (next < items.length) {
        const item = items[next++] as T;
        await fn(item);
      }
    }),
  );
}

function mobileToolchain(): string | null {
  try {
    execFileSync('flutter', ['--version'], { stdio: 'ignore', timeout: 60_000 });
    return null;
  } catch {
    return 'no Flutter toolchain or Android emulator on this host (no /dev/kvm); mobile screens need apps/mobile semantics tests in a Flutter CI job';
  }
}

async function main(): Promise<void> {
  const ctx = loadStackContext();
  const pending = loadPendingFixes(trackDir);
  const r: Recorder = {
    rec: new ResultsRecorder(ctx.outDir, UNIT, { pending }),
    failed: [],
    details: {},
  };
  const doc = loadScreensDoc();
  const plan = planScreens(listWebRoutes(), doc.screens);
  const filter = process.env['AITEST_T11_SCREENS']
    ? new RegExp(process.env['AITEST_T11_SCREENS'])
    : null;
  const probed = await probeIds(ctx);
  const resolved = resolveScreens(ctx, plan.screens, probed).filter(
    (s) => !filter || filter.test(s.id),
  );
  writeFileSync(
    join(ctx.outDir, 'screen-plan.json'),
    `${JSON.stringify(
      {
        manual: doc.source,
        codeOnly: plan.codeOnly,
        manualOnly: plan.manualOnly,
        screens: resolved.map((s) => ({
          id: s.id,
          actor: actorLabel(s.actor),
          url: s.url,
          unresolved: s.unresolved,
          ...(s.note ? { note: s.note } : {}),
          manualRole: s.manual?.role,
        })),
      },
      null,
      2,
    )}\n`,
  );

  // Drift between the manual and the route tree (the unit test only holds lower bounds).
  r.rec.record('plan:manual-screens-have-routes', plan.manualOnly.length === 0, {
    detail: `${plan.manualOnly.length} manual screens with no page route${plan.manualOnly.length ? `: ${plan.manualOnly.slice(0, 20).join(', ')}` : ''}`,
  });
  const webRoutes = plan.screens.filter((s) => s.webRoute).length;
  r.rec.coverage(
    'page routes the manual lists (the rest use the default actor)',
    webRoutes - plan.codeOnly.length,
    webRoutes,
  );
  // Fonts for the language pass.
  const fonts = fontCoverage();
  writeFileSync(join(ctx.outDir, 'fonts.json'), `${JSON.stringify(fonts, null, 2)}\n`);
  for (const l of INDIC_LOCALES) {
    record(r, { app: 'browser', route: '/' }, 'indic', 'fonts', (fonts[l] ?? []).length > 0, {
      suffix: l,
      detail: `${l}: ${(fonts[l] ?? []).join('; ') || 'no font'}`,
    });
  }

  const mobileReason = mobileToolchain();
  const tokens = new Map<string, string>();
  const rows: RouteRow[] = [];
  const checked = new Set<string>();
  const web = resolved.filter((s) => s.app !== 'mobile');
  for (const s of resolved.filter((x) => x.app === 'mobile')) {
    record(r, s, 'load', 'renders', 'skip', {
      reason: mobileReason ?? 'mobile semantics checks are not implemented in this harness',
    });
  }
  const browser = await chromium.launch();
  const started = Date.now();
  try {
    let done = 0;
    await pool(web, Number(process.env['AITEST_T11_WORKERS'] ?? 2), async (s0) => {
      const s =
        s0.actor.kind === 'excluded'
          ? { ...s0, actor: { kind: 'tenant', role: 'admin' } as Actor }
          : s0;
      if (s.unresolved.length) {
        record(r, s, 'load', 'renders', 'skip', {
          reason: `no record for route param ${s.unresolved.join(', ')} in the synthetic seed${s.note ? `: ${s.note}` : ''}`,
        });
        return;
      }
      if (await checkScreen(ctx, browser, r, s, tokens, rows)) checked.add(s.id);
      done++;
      if (done % 10 === 0)
        process.stdout.write(
          `[t11] ${done}/${web.length} screens, ${Math.round((Date.now() - started) / 1000)} s\n`,
        );
    });
    let indicDone = 0;
    let indicTotal = 0;
    if (process.env['AITEST_T11_INDIC'] !== '0') {
      const missing = new Set(missingLocales(fonts));
      const jobs = resolved
        .filter((s) => INDIC_SCREENS.includes(s.id) && checked.has(s.id))
        .flatMap((s) => INDIC_LOCALES.map((l) => ({ s, l })));
      indicTotal = INDIC_SCREENS.length * INDIC_LOCALES.length;
      await pool(jobs, Number(process.env['AITEST_T11_WORKERS'] ?? 2), async ({ s, l }) => {
        if (missing.has(l)) return;
        if (await indicCheck(ctx, browser, r, s, l, new Set(fonts[l]), tokens)) indicDone++;
      });
    }
    r.rec.coverage('indian-language screen × locale renders checked', indicDone, indicTotal);
  } finally {
    await browser.close();
  }

  const total = plan.screens.length;
  r.rec.coverage('screens checked (all checks ran) of the manual screens', checked.size, total);
  for (const app of [...new Set(plan.screens.map((s) => s.app))].sort()) {
    const all = plan.screens.filter((s) => s.app === app).length;
    r.rec.coverage(
      `screens checked: ${app}`,
      [...checked].filter((id) => id.startsWith(`${app}:`)).length,
      all,
    );
  }

  const groups = groupFailures(r.failed);
  const fw = new FindingsWriter(ctx.outDir, '11');
  const ids: string[] = [];
  for (const g of groups) {
    const f = fw.add(findingFor(g));
    f.patch = `patches/${f.id}.patch`;
    ids.push(f.id);
  }
  fw.write();
  r.rec.write();
  writeFileSync(
    join(ctx.outDir, 'a11y-by-route.csv'),
    routeCsv(rows.sort((a, b) => a.screen.localeCompare(b.screen))),
  );
  writeFileSync(join(ctx.outDir, 'a11y-details.json'), `${JSON.stringify(r.details, null, 2)}\n`);
  writeFileSync(
    join(ctx.outDir, 'proposed-pending-fixes.json'),
    `${JSON.stringify(proposedPendingFixes(groups, ids), null, 2)}\n`,
  );
  const c = r.rec.summary().counts;
  process.stdout.write(
    `[t11] screens checked ${checked.size}/${total}; cases run ${c.run}, pass ${c.pass}, fail ${c.fail}, skip ${c.skip}, pending-fix ${c['pending-fix']}, fixed-pending-restore ${c['fixed-pending-restore']}; findings ${groups.length}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`[t11] ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
