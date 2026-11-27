/**
 * Static part of the web route-guard model: which guard calls protect a page.
 *
 * A Next page is rendered inside every `layout.tsx` between `src/app` and the
 * page's folder. The guards that deny a whole page are `if (!guard(...))`
 * returns in those layouts or in the page itself, plus the
 * `<RequireRoutePermission resource=... action=...>` wrapper. Guard calls used
 * any other way (to hide a button, to pick a list) are "soft": they do not
 * decide whether the page opens, so the model leaves those pages open-or-denied.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/** Guard functions the evaluator knows how to call (apps/web/src/lib/...). */
export const KNOWN_GUARDS = [
  'canAccessDashboardDomain',
  'hasDashboardDomainRouteAccess',
  'hasReportRoleDashboardRouteAccess',
  'canAccessReportRoleDashboard',
  'canAccessAdminRoutes',
  'canAccessExaminationRoutes',
  'canSeePlatformSections',
  'canAccessHealthRecords',
  'canAccessTenantWideHealthLists',
  'canAccessPhiAccessLogs',
  'hasSessionPermission',
  'RequireRoutePermission',
] as const;
export type GuardName = (typeof KNOWN_GUARDS)[number];

export interface GuardCall {
  fn: GuardName;
  /** String literal arguments in order (session/roles arguments are dropped). */
  args: string[];
  /** Guards joined by `&&` in one `if (!a && !b)`: the page opens when any passes. */
  anyOf?: GuardCall[];
  file: string;
}

export interface PageGuards {
  chain: string[];
  hard: GuardCall[];
  soft: Array<{ fn: GuardName; file: string }>;
}

const KNOWN = new Set<string>(KNOWN_GUARDS);
const literalArgs = (raw: string): string[] =>
  [...raw.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2] ?? '');

/** `if (!a(...))`, `if (!(await a(...)))` and `if (!a(...) && !b(...))`. */
const IF_NOT_RE =
  /if\s*\(\s*!\s*\(?\s*(?:await\s+)?([A-Za-z]+)\(([^)]*)\)\s*\)?\s*(?:&&\s*!\s*\(?\s*(?:await\s+)?([A-Za-z]+)\(([^)]*)\)\s*\)?\s*)?\)/g;
const REQUIRE_RE = /<RequireRoutePermission\b([^>]*)>/g;

export function extractGuards(text: string, file: string): Omit<PageGuards, 'chain'> {
  const hard: GuardCall[] = [];
  const hardNames = new Set<string>();
  for (const m of text.matchAll(IF_NOT_RE)) {
    const a = m[1] ?? '';
    const b = m[3];
    if (!KNOWN.has(a)) continue;
    const first: GuardCall = { fn: a as GuardName, args: literalArgs(m[2] ?? ''), file };
    hardNames.add(a);
    if (b && KNOWN.has(b)) {
      hardNames.add(b);
      const second: GuardCall = { fn: b as GuardName, args: literalArgs(m[4] ?? ''), file };
      hard.push({ ...first, anyOf: [first, second] });
    } else hard.push(first);
  }
  for (const m of text.matchAll(REQUIRE_RE)) {
    const attrs = m[1] ?? '';
    const resource = /resource="([^"]+)"/.exec(attrs)?.[1];
    if (!resource) continue;
    const action = /action="([^"]+)"/.exec(attrs)?.[1] ?? 'create';
    hard.push({ fn: 'RequireRoutePermission', args: [resource, action], file });
    hardNames.add('RequireRoutePermission');
  }
  const soft: Array<{ fn: GuardName; file: string }> = [];
  for (const g of KNOWN_GUARDS) {
    if (hardNames.has(g)) continue;
    if (new RegExp(`\\b${g}\\(`).test(text)) soft.push({ fn: g, file });
  }
  return { hard, soft };
}

/** Layout files from `src/app` down to the page folder, then the page itself. */
export function layoutChain(repoRoot: string, pageFile: string): string[] {
  const abs = join(repoRoot, pageFile);
  const appRoot = abs.slice(0, abs.indexOf(`${sep}app${sep}`) + `${sep}app`.length);
  const dirs: string[] = [];
  for (let d = dirname(abs); d.length >= appRoot.length; d = dirname(d)) {
    dirs.unshift(d);
    if (d === appRoot) break;
  }
  const out: string[] = [];
  for (const d of dirs) {
    const layout = join(d, 'layout.tsx');
    if (existsSync(layout)) out.push(relative(repoRoot, layout));
  }
  out.push(pageFile);
  return out;
}

export function pageGuards(repoRoot: string, pageFile: string): PageGuards {
  const chain = layoutChain(repoRoot, pageFile);
  const hard: GuardCall[] = [];
  const soft: Array<{ fn: GuardName; file: string }> = [];
  for (const f of chain) {
    const g = extractGuards(readFileSync(join(repoRoot, f), 'utf8'), f);
    hard.push(...g.hard);
    soft.push(...g.soft);
  }
  return { chain, hard, soft };
}

/** PUBLIC_PATHS of apps/web/src/middleware.ts (not exported, so read from source). */
export function parsePublicPaths(middlewareText: string): string[] {
  const block = /const PUBLIC_PATHS = \[([\s\S]*?)\];/.exec(middlewareText)?.[1];
  if (!block) throw new Error('PUBLIC_PATHS not found in middleware.ts');
  const code = block
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
  return [...code.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
}

export function isPublicPath(pathname: string, publicPaths: readonly string[]): boolean {
  return publicPaths.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** What the web should do with a page for one principal. */
export type WebExpect =
  'public' | 'login' | 'portal-P' | 'portal-S' | 'redirect' | 'denied' | 'open' | 'open-or-denied';

export interface WebGuardDecision {
  expect: WebExpect;
  /** Guard or middleware rule that decided. */
  by: string;
}
