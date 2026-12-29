import { describe, expect, it } from 'vitest';
import { listWebRoutes, type WebRoute } from '../../foundation/index.js';
import {
  loadScreensDoc,
  parseCsv,
  screenKey,
  screensFromAssignment,
  type ManualScreen,
} from './extract-screens.js';
import {
  actorForRoleLabel,
  API_ID_PROBES,
  defaultActor,
  FIXED_PARAMS,
  FIXTURE_PARAM_TABLES,
  firstIdOf,
  idOf,
  INDIC_SCREENS,
  planScreens,
  splitScreenKey,
} from './screens.js';

describe('manual screen list', () => {
  it('parses quoted CSV cells with commas, quotes and newlines', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi""\nthere"\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"\nthere'],
    ]);
  });

  it('prefixes routes of the other apps and mobile with the app', () => {
    expect(screenKey('students', '/students')).toBe('/students');
    expect(screenKey('admin-console', '/tenants')).toBe('admin-console:/tenants');
    expect(screenKey('mobile', '/login')).toBe('mobile:/login');
    const rows = screensFromAssignment(
      'screen,module,chapter,group,host,role,expected_verification,uat_render_result,screenshot,status,notes\n' +
        '/,public-website,30,E,h,anonymous (visitor),live,-,-,included,\n',
    );
    expect(rows).toEqual([
      {
        screen: 'public-website:/',
        module: 'public-website',
        chapter: '30',
        role: 'anonymous (visitor)',
        verification: 'live',
        status: 'included',
      },
    ]);
  });

  it('screens.json holds the 284 screens of the manual (inventory revision 2)', () => {
    const doc = loadScreensDoc();
    // Revision 2 (assignment.r2.csv) drops /signup, removed by #901; revision 1 had 285.
    expect(doc.screens).toHaveLength(284);
    expect(doc.screens.some((s) => s.screen === '/signup')).toBe(false);
    expect(doc.source.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.screens.filter((s) => s.screen.startsWith('mobile:'))).toHaveLength(31);
  });
});

describe('actors', () => {
  it('maps the manual role labels', () => {
    expect(actorForRoleLabel('principal')).toEqual({ kind: 'tenant', role: 'principal' });
    expect(actorForRoleLabel('guardian (parent)')).toEqual({ kind: 'tenant', role: 'guardian' });
    expect(actorForRoleLabel('admin (tenant admin)')).toEqual({ kind: 'tenant', role: 'admin' });
    expect(actorForRoleLabel('super-admin (platform admin)')).toEqual({
      kind: 'tenant',
      role: 'super-admin',
    });
    expect(actorForRoleLabel('transport_officer')).toEqual({
      kind: 'tenant',
      role: 'transport_officer',
    });
    expect(actorForRoleLabel('anonymous (applicant)')).toEqual({ kind: 'anonymous' });
    expect(
      actorForRoleLabel(
        'platform operator (no test account; screens behind sign-in are code-only)',
      ),
    ).toEqual({ kind: 'platform', role: 'platform_admin' });
    expect(actorForRoleLabel('any signed-in user (enrolling in two-step sign-in)')).toEqual({
      kind: 'tenant',
      role: 'admin',
    });
    expect(
      actorForRoleLabel('as in the route guard of apps/mobile/lib/core/router/app_router.dart'),
    ).toEqual({
      kind: 'mobile',
    });
    expect(actorForRoleLabel('-')).toEqual({ kind: 'excluded' });
  });

  it('falls back by route for pages the manual does not list', () => {
    expect(defaultActor('web', '/parent/fees')).toEqual({ kind: 'tenant', role: 'guardian' });
    expect(defaultActor('web', '/student')).toEqual({ kind: 'tenant', role: 'student' });
    expect(defaultActor('web', '/students')).toEqual({ kind: 'tenant', role: 'admin' });
    expect(defaultActor('admin-console', '/plans')).toEqual({
      kind: 'platform',
      role: 'platform_admin',
    });
    expect(defaultActor('admin-console', '/login')).toEqual({ kind: 'anonymous' });
    expect(defaultActor('public-website', '/about')).toEqual({ kind: 'anonymous' });
  });

  it('splits manual keys', () => {
    expect(splitScreenKey('/x/y')).toEqual({ app: 'web', route: '/x/y' });
    expect(splitScreenKey('registration-portal:/track')).toEqual({
      app: 'registration-portal',
      route: '/track',
    });
  });
});

describe('planScreens on a fixture', () => {
  const route = (app: WebRoute['app'], r: string): WebRoute => ({
    app,
    route: r,
    file: `${r}/page.tsx`,
    dynamic: [],
  });
  const manual = (screen: string, role: string): ManualScreen => ({
    screen,
    module: 'm',
    chapter: '1',
    role,
    verification: 'live',
    status: 'included',
  });
  const plan = planScreens(
    [route('web', '/students'), route('web', '/parent/fees'), route('admin-console', '/login')],
    [
      manual('/students', 'principal'),
      manual('/gone', 'principal'),
      manual('admin-console:/login', 'platform operator'),
      manual('mobile:/login', 'as in the route guard'),
    ],
  );

  it('lists code routes the manual lacks and manual screens the code lacks', () => {
    expect(plan.codeOnly).toEqual(['web:/parent/fees']);
    expect(plan.manualOnly).toEqual(['web:/gone']);
    expect(plan.screens.map((s) => s.id)).toEqual([
      'web:/students',
      'web:/parent/fees',
      'admin-console:/login',
      'mobile:/login',
    ]);
  });

  it('takes the manual role, falls back by route, and signs public pages out', () => {
    const by = new Map(plan.screens.map((s) => [s.id, s.actor]));
    expect(by.get('web:/students')).toEqual({ kind: 'tenant', role: 'principal' });
    expect(by.get('web:/parent/fees')).toEqual({ kind: 'tenant', role: 'guardian' });
    expect(by.get('admin-console:/login')).toEqual({ kind: 'anonymous' });
    expect(by.get('mobile:/login')).toEqual({ kind: 'mobile' });
  });
});

describe('planScreens on the real tree', () => {
  const plan = planScreens(listWebRoutes(), loadScreensDoc().screens);

  // Lower bounds only: the web route tree changes in PRs that do not run this package's tests.
  // Drift (manual screens with no route, routes the manual lacks) is a case of the weekly suite.
  it('joins the page routes with the manual and adds the mobile screens', () => {
    const web = plan.screens.filter((s) => s.webRoute);
    expect(web.length).toBeGreaterThanOrEqual(250);
    expect(web.filter((s) => s.manual).length).toBeGreaterThanOrEqual(240);
    expect(plan.screens.filter((s) => s.app === 'mobile')).toHaveLength(31);
    expect(plan.screens.length).toBe(web.length + 31);
  });

  it('signs the admin console sign-in page out and the rest in as the operator', () => {
    const by = new Map(plan.screens.map((s) => [s.id, s]));
    expect(by.get('admin-console:/login')?.actor).toEqual({ kind: 'anonymous' });
    expect(by.get('admin-console:/tenants')?.actor).toEqual({
      kind: 'platform',
      role: 'platform_admin',
    });
    expect(by.get('web:/parent/fees')?.actor).toEqual({ kind: 'tenant', role: 'guardian' });
  });

  it('names only screens that exist', () => {
    const ids = new Set(plan.screens.map((s) => s.id));
    const named = [
      ...Object.keys(FIXTURE_PARAM_TABLES),
      ...Object.keys(FIXED_PARAMS),
      ...Object.keys(API_ID_PROBES),
      ...INDIC_SCREENS,
    ];
    expect(named.filter((id) => !ids.has(id))).toEqual([]);
    expect(INDIC_SCREENS).toHaveLength(15);
  });
});

describe('id probes', () => {
  it('takes the first id of the list shapes the gateway returns', () => {
    expect(firstIdOf([{ id: 'a' }])).toBe('a');
    expect(firstIdOf({ data: [{ id: 'b' }], meta: {} })).toBe('b');
    expect(firstIdOf({ items: [{ name: 'x' }, { id: 'c' }] })).toBe('c');
    expect(firstIdOf({ data: { items: [{ id: 'd' }] } })).toBe('d');
    expect(firstIdOf({ data: [] })).toBeUndefined();
    expect(idOf({ id: 'e' })).toBe('e');
    expect(idOf({ data: { id: 'f' } })).toBe('f');
  });
});
