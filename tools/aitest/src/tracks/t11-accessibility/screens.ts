/**
 * Screen plan: every page route of the six Next apps (listWebRoutes) joined
 * with the manual's 285-screen list (screens.json), each with the actor the
 * manual says uses it. Mobile screens come from the manual only; they are
 * planned and skipped when no emulator/Flutter toolchain exists.
 */
import type { WebApp, WebRoute } from '../../foundation/index.js';

import type { ManualScreen } from './extract-screens.js';

export type Actor =
  | { kind: 'anonymous' }
  | { kind: 'tenant'; role: string }
  | { kind: 'platform'; role: string }
  | { kind: 'mobile' }
  | { kind: 'excluded' };

/** Maps a manual role label (assignment.csv `role`) to a session actor. */
export function actorForRoleLabel(label: string): Actor {
  const l = label.trim().toLowerCase();
  if (l === '-' || l === '') return { kind: 'excluded' };
  if (l.startsWith('as in the route guard of apps/mobile')) return { kind: 'mobile' };
  if (l.startsWith('anonymous')) return { kind: 'anonymous' };
  if (l.startsWith('platform operator')) return { kind: 'platform', role: 'platform_admin' };
  if (l.startsWith('super-admin')) return { kind: 'tenant', role: 'super-admin' };
  if (l.startsWith('admin')) return { kind: 'tenant', role: 'admin' };
  if (l.startsWith('guardian') || l.startsWith('parent'))
    return { kind: 'tenant', role: 'guardian' };
  if (l.startsWith('any signed-in user')) return { kind: 'tenant', role: 'admin' };
  const first = /^[a-z_-]+/.exec(l)?.[0];
  if (!first) throw new Error(`unknown manual role label: ${label}`);
  return { kind: 'tenant', role: first };
}

export function actorLabel(a: Actor): string {
  switch (a.kind) {
    case 'tenant':
      return a.role;
    case 'platform':
      return `platform:${a.role}`;
    default:
      return a.kind;
  }
}

export type ScreenApp = WebApp | 'mobile';

/** `/x` → web, `<app>:/x` → that app. */
export function splitScreenKey(key: string): { app: ScreenApp; route: string } {
  const m = /^([a-z-]+):(\/.*)$/.exec(key);
  if (!m) return { app: 'web', route: key };
  return { app: m[1] as ScreenApp, route: m[2] ?? '/' };
}

export interface PlannedScreen {
  /** `<app>:<route>`, the case id stem. */
  id: string;
  app: ScreenApp;
  route: string;
  actor: Actor;
  webRoute?: WebRoute;
  manual?: ManualScreen;
}

export interface ScreenPlan {
  screens: PlannedScreen[];
  /** Page routes in code that the manual does not list (default actor used). */
  codeOnly: string[];
  /** Manual screens with no page route in code (mobile excluded). */
  manualOnly: string[];
}

/**
 * Fallback actor for a page route the manual does not list: portal prefixes
 * as their portal role, admin-console as the platform operator, other web
 * pages as the tenant admin, secondary apps anonymous.
 */
export function defaultActor(app: WebApp, route: string): Actor {
  if (app === 'admin-console') {
    return route === '/login' || route === '/forbidden'
      ? { kind: 'anonymous' }
      : { kind: 'platform', role: 'platform_admin' };
  }
  if (app !== 'web') return { kind: 'anonymous' };
  if (route === '/parent' || route.startsWith('/parent/'))
    return { kind: 'tenant', role: 'guardian' };
  if (route === '/student' || route.startsWith('/student/'))
    return { kind: 'tenant', role: 'student' };
  return { kind: 'tenant', role: 'admin' };
}

export const PUBLIC_SCREENS: ReadonlySet<string> = new Set([
  'admin-console:/login',
  'admin-console:/forbidden',
]);

export function planScreens(
  webRoutes: readonly WebRoute[],
  manual: readonly ManualScreen[],
): ScreenPlan {
  const byKey = new Map<string, ManualScreen>();
  for (const m of manual) {
    const { app, route } = splitScreenKey(m.screen);
    byKey.set(`${app}:${route}`, m);
  }
  const seen = new Set<string>();
  const screens: PlannedScreen[] = [];
  const codeOnly: string[] = [];
  for (const r of webRoutes) {
    const id = `${r.app}:${r.route}`;
    seen.add(id);
    const m = byKey.get(id);
    if (!m) codeOnly.push(id);
    // The manual files the console's sign-in and forbidden pages under the
    // operator; both are public pages a signed-out operator sees.
    const signedOut = PUBLIC_SCREENS.has(id);
    screens.push({
      id,
      app: r.app,
      route: r.route,
      actor: signedOut
        ? { kind: 'anonymous' }
        : m
          ? actorForRoleLabel(m.role)
          : defaultActor(r.app, r.route),
      webRoute: r,
      ...(m ? { manual: m } : {}),
    });
  }
  const manualOnly: string[] = [];
  for (const [id, m] of byKey) {
    if (seen.has(id)) continue;
    const { app, route } = splitScreenKey(m.screen);
    if (app === 'mobile') {
      screens.push({ id, app, route, actor: { kind: 'mobile' }, manual: m });
    } else manualOnly.push(id);
  }
  return { screens, codeOnly, manualOnly };
}

/**
 * Route params the fixture manifest cannot name: the table (tenant S) or the
 * fixed value that gives the page a real record. Values that only the
 * gateway knows (report templates, workflow definitions, report-card jobs,
 * platform catalogue entries) are fetched at run time (API_ID_PROBES).
 */
export const FIXTURE_PARAM_TABLES: Readonly<Record<string, string>> = {
  'web:/admissions/[id]': 'admission_applications',
  'web:/assessments/schemes/[id]/edit': 'grading_schemes',
  'web:/communication/circulars/[id]': 'comms_circulars',
  'web:/library/[id]': 'library_items',
};

export const FIXED_PARAMS: Readonly<Record<string, Record<string, string>>> = {
  // institutionTypeToApplySlug values: primary | secondary | tvet | preschool.
  'registration-portal:/apply/[institutionType]': { institutionType: 'primary' },
  'registration-portal:/apply/[institutionType]/documents': { institutionType: 'primary' },
  'registration-portal:/apply/[institutionType]/review': { institutionType: 'primary' },
  // Seeded by tools/scripts/uatenv/uatenv-detail-records.sql (admission_applications).
  'registration-portal:/track/[trackingNumber]': { trackingNumber: 'UAT-D17-0001' },
};

export interface ApiIdProbe {
  param: string;
  path: string;
  as: 'tenant-admin' | 'platform';
  /** Body POSTed to `path` when the list is empty (throwaway stack only). */
  create?: unknown;
}

/** One-step approval definition (apps/api-gateway/src/workflow-ui-plugin.ts POST body). */
export const SAMPLE_WORKFLOW = {
  name: 'aitest a11y sample approval',
  module: 'staff',
  steps: [{ name: 'Principal approval', approverRole: 'principal' }],
};

export const API_ID_PROBES: Readonly<Record<string, ApiIdProbe>> = {
  'web:/reports/[id]/results': {
    param: 'id',
    path: '/api/v1/reports/templates',
    as: 'tenant-admin',
  },
  'web:/workflows/definitions/[id]': {
    param: 'id',
    path: '/api/v1/workflows/definitions',
    as: 'tenant-admin',
    create: SAMPLE_WORKFLOW,
  },
  'web:/institutions/[id]/gradebook/report-cards/[jobId]': {
    param: 'jobId',
    path: '/api/v1/gradebook/report-cards',
    as: 'tenant-admin',
  },
  'admin-console:/plans/[id]': { param: 'id', path: '/api/v1/plans', as: 'platform' },
  'admin-console:/plugins/[id]': { param: 'id', path: '/api/v1/plugins', as: 'platform' },
  'admin-console:/themes/[id]': { param: 'id', path: '/api/v1/themes', as: 'platform' },
  'admin-console:/tenants/[id]': { param: 'id', path: '/api/v1/tenants', as: 'platform' },
};

/** Id of a single-record response (`{id}` or `{data: {id}}`). */
export function idOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const o = body as Record<string, unknown>;
  if (typeof o['id'] === 'string' && o['id']) return o['id'];
  return o['data'] && !Array.isArray(o['data']) ? idOf(o['data']) : undefined;
}

/** First record id of a list response (`[...]`, `{data}`, `{items}`, `{data: {items}}`). */
export function firstIdOf(body: unknown): string | undefined {
  const pick = (v: unknown): unknown[] | undefined => {
    if (Array.isArray(v)) return v as unknown[];
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const k of ['data', 'items', 'results', 'templates', 'definitions', 'plans']) {
        const inner = pick(o[k]);
        if (inner) return inner;
      }
    }
    return undefined;
  };
  for (const item of pick(body) ?? []) {
    if (item && typeof item === 'object') {
      const id = (item as Record<string, unknown>)['id'];
      if (typeof id === 'string' && id) return id;
    }
  }
  return undefined;
}

/** Query string some screens need to show their real state. */
export const SCREEN_QUERY: Readonly<Record<string, string>> = {
  'registration-portal:/apply/[institutionType]':
    'institutionId=00000000-0000-4000-8000-00000000a551',
  'registration-portal:/apply/[institutionType]/documents':
    'institutionId=00000000-0000-4000-8000-00000000a551',
  'registration-portal:/apply/[institutionType]/review':
    'institutionId=00000000-0000-4000-8000-00000000a551',
};

/**
 * The 15 key screens the Indian-language pass renders in every locale
 * (web app, the screens most users open first).
 */
export const INDIC_SCREENS: readonly string[] = [
  'web:/login',
  'web:/',
  'web:/students',
  'web:/students/[id]',
  'web:/attendance',
  'web:/fees',
  'web:/examinations',
  'web:/staff',
  'web:/library',
  'web:/communication',
  'web:/parent',
  'web:/parent/fees',
  'web:/student',
  'web:/student/timetable',
  'web:/admissions',
];

export const INDIC_LOCALES = ['hi', 'mr', 'ta', 'te', 'bn', 'gu', 'kn', 'ar'] as const;
export type IndicLocale = (typeof INDIC_LOCALES)[number];
