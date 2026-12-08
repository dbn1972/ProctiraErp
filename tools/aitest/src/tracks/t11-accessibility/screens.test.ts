import { describe, expect, it } from 'vitest';
import { listWebRoutes } from '../../foundation/index.js';
import { loadScreensDoc, parseCsv, screenKey, screensFromAssignment } from './extract-screens.js';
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

  it('screens.json holds the 285 screens of the manual', () => {
    const doc = loadScreensDoc();
    expect(doc.screens).toHaveLength(285);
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

describe('planScreens on the real tree', () => {
  const plan = planScreens(listWebRoutes(), loadScreensDoc().screens);

  it('joins every page route with the manual and adds the mobile screens', () => {
    expect(plan.screens).toHaveLength(285);
    expect(plan.manualOnly).toEqual([]);
    expect(plan.screens.filter((s) => s.app === 'mobile')).toHaveLength(31);
    expect(plan.screens.filter((s) => s.webRoute)).toHaveLength(254);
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
