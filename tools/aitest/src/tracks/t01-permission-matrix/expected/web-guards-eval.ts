/**
 * Child-process evaluator of the apps/web route guards. Run by web-guards.ts as
 *   node --import tsx --import ./web-alias-register.mjs web-guards-eval.ts <input.json>
 * with cwd tools/aitest and AITEST_WEB_SRC=<repo>/apps/web/src. It imports the
 * real middleware helpers and guard functions from the web source and prints
 * one decision per (principal, page) as JSON on stdout.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  isPublicPath,
  pageGuards,
  parsePublicPaths,
  type GuardCall,
  type PageGuards,
  type WebGuardDecision,
} from './web-guard-model.js';

interface Input {
  repoRoot: string;
  principals: Array<{ key: string; claims: Record<string, unknown> }>;
  pages: Array<{ route: string; file: string; url: string }>;
}

type Session = { user: Record<string, unknown> & { roles: Array<Record<string, unknown>> } };
type Fn = (...a: unknown[]) => unknown;

const input = JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')) as Input;
const web = (rel: string) => pathToFileURL(join(input.repoRoot, 'apps/web/src', rel)).href;
const mw = (await import(web('middleware.ts'))) as Record<string, Fn>;
const domain = (await import(web('lib/auth/domain-route-guards.ts'))) as Record<string, Fn>;
const perm = (await import(web('lib/auth/permission-guards.ts'))) as Record<string, Fn>;
const exam = (await import(web('lib/auth/examination-route-guards.ts'))) as Record<string, Fn>;
const health = (await import(web('lib/api/health.ts'))) as Record<string, Fn>;
const claimsMod = (await import(web('lib/auth/token-claims.ts'))) as Record<string, Fn>;
const tokenMod = (await import(web('lib/auth/verified-token.ts'))) as Record<string, Fn>;

const call = (mod: Record<string, Fn>, name: string, ...args: unknown[]): boolean => {
  const f = mod[name];
  if (typeof f !== 'function') throw new Error(`web guard ${name} is not exported`);
  return Boolean(f(...args));
};

function evaluate(g: GuardCall, s: Session): boolean {
  if (g.anyOf) return g.anyOf.some((x) => evaluate(x, s));
  const roles = s.user.roles;
  switch (g.fn) {
    case 'canAccessDashboardDomain':
    case 'hasDashboardDomainRouteAccess':
      // domain-route-access.ts: requireSession + canAccessDashboardDomain.
      return call(domain, 'canAccessDashboardDomain', s, g.args[0]);
    case 'canAccessReportRoleDashboard':
    case 'hasReportRoleDashboardRouteAccess':
      return call(domain, 'canAccessReportRoleDashboard', s);
    case 'canAccessAdminRoutes':
    case 'canSeePlatformSections':
      return call(perm, g.fn, s);
    case 'canAccessExaminationRoutes':
      return call(exam, g.fn, s);
    case 'canAccessHealthRecords':
    case 'canAccessTenantWideHealthLists':
    case 'canAccessPhiAccessLogs':
      return call(health, g.fn, roles);
    case 'hasSessionPermission':
    case 'RequireRoutePermission':
      return call(perm, 'sessionHasPermission', s, g.args[0], g.args[1] ?? 'create');
  }
}

const publicPaths = parsePublicPaths(
  readFileSync(join(input.repoRoot, 'apps/web/src/middleware.ts'), 'utf8'),
);
const pages: Record<string, PageGuards> = {};
for (const p of input.pages) pages[p.route] = pageGuards(input.repoRoot, p.file);

const decisions: Record<string, Record<string, WebGuardDecision>> = {};
for (const pr of input.principals) {
  const out: Record<string, WebGuardDecision> = {};
  // Same shape as getSession() in apps/web/src/lib/auth/server.ts.
  const normalised = (claimsMod['normaliseTokenClaims'] as Fn)(pr.claims) as Session['user'];
  const tenantId = (tokenMod['tenantIdFromClaims'] as Fn)(pr.claims) as string | null;
  const session: Session = { user: { ...normalised, tenantId: tenantId ?? '' } };
  const platformOperator = Boolean((tokenMod['isPlatformOperatorClaims'] as Fn)(pr.claims));
  const roleIds = (mw['jwtRoleIds'] as Fn)(pr.claims) as string[];
  for (const p of input.pages) {
    const path = p.url.split('?')[0] ?? p.url;
    const bare = (mw['institutionBareDetailRedirect'] as Fn)(path) as string | null;
    if (bare) {
      out[p.route] = { expect: 'redirect', by: 'middleware:institution-overview' };
      continue;
    }
    if (isPublicPath(path, publicPaths)) {
      out[p.route] = { expect: 'public', by: 'middleware:PUBLIC_PATHS' };
      continue;
    }
    if (platformOperator) {
      out[p.route] = { expect: 'login', by: 'verified-token:platform-operator-refused' };
      continue;
    }
    const bounce = (mw['portalRoleRedirect'] as Fn)(path, roleIds) as string | null;
    if (bounce) {
      out[p.route] = {
        expect: bounce === '/parent' ? 'portal-P' : 'portal-S',
        by: 'middleware:portalRoleRedirect',
      };
      continue;
    }
    const g = pages[p.route];
    const failed = g?.hard.find((h) => !evaluate(h, session));
    if (failed) {
      const name = failed.anyOf ? failed.anyOf.map((x) => x.fn).join('|') : failed.fn;
      out[p.route] = {
        expect: 'denied',
        by: `${name}(${failed.args.join(',')}) in ${failed.file}`,
      };
    } else if (g && g.soft.length > 0) {
      out[p.route] = {
        expect: 'open-or-denied',
        by: `soft:${[...new Set(g.soft.map((x) => x.fn))].join('|')}`,
      };
    } else {
      out[p.route] = {
        expect: 'open',
        by: g && g.hard.length > 0 ? `passed:${g.hard.map((h) => h.fn).join('|')}` : 'session-only',
      };
    }
  }
  decisions[pr.key] = out;
}

process.stdout.write(JSON.stringify({ publicPaths, pages, decisions }));
