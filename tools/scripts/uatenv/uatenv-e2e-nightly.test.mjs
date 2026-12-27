/**
 * UAT nightly runner contract (UAT E3 item 9): the nightly spec list comes from the CI
 * workflow unchanged, every not-applicable test carries a reviewed class reason and names a
 * real test, the exclusion pattern removes exactly those tests, and the harness users exist.
 *
 * Run: node --test tools/scripts/uatenv/uatenv-e2e-nightly.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWLIST_PATH,
  MIN_GATEWAY_RATE_LIMIT,
  NA_CLASSES,
  childEnv,
  grepInvertPattern,
  loadAllowlist,
  nightlySpecs,
  planRun,
  rateLimitProblem,
  validateAllowlist,
} from './uatenv-e2e-nightly.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKFLOW = join(ROOT, '.github/workflows/e2e-backend-ready.yml');
const E2E_DIR = join(ROOT, 'apps/web/e2e');
const readSpec = (spec) => readFileSync(join(E2E_DIR, spec), 'utf8');

test('the spec list is the CI NIGHTLY_SPECS block, read and not copied', () => {
  const specs = nightlySpecs(readFileSync(WORKFLOW, 'utf8'));
  assert.ok(specs.length >= 70, `expected the nightly list, got ${specs.length}`);
  assert.equal(new Set(specs).size, specs.length, 'duplicate spec');
  for (const s of specs) {
    assert.match(s, /^e2e\/[\w.-]+\.spec\.ts$/);
    assert.ok(existsSync(join(ROOT, 'apps/web', s)), `${s} does not exist`);
  }
  const runner = readFileSync(join(ROOT, 'tools/scripts/uatenv/uatenv-e2e-nightly.mjs'), 'utf8');
  assert.doesNotMatch(runner, /08b-legal-pages|101-students-screens-write/, 'no copied spec list');
});

test('every not-applicable entry is valid, reasoned and names a real test', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const specs = nightlySpecs(readFileSync(WORKFLOW, 'utf8'));
  assert.deepEqual(validateAllowlist(allowlist, specs, readSpec), []);
  assert.deepEqual(Object.keys(allowlist.classes).sort(), [...NA_CLASSES].sort());
  for (const [name, c] of Object.entries(allowlist.classes)) {
    assert.ok(c.reason.length >= 120, `${name}: reason too short`);
  }
  // Blocked-by-defect failures are fixed, never allowlisted.
  const text = readFileSync(ALLOWLIST_PATH, 'utf8');
  assert.doesNotMatch(text, /AUDIT_UNAVAILABLE|UATENV-D4[0-2]|E3F-N[13]|E2E-N[1-4]/);
});

test('the direct-DB reason states the policy, the coverage it drops and the follow-up', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const { reason } = allowlist.classes.NA_DIRECT_DB;
  // The host can reach the UAT database; not writing it outside the API is a policy choice.
  assert.doesNotMatch(reason, /does not expose|not reachable|cannot reach/i);
  assert.match(reason, /policy/i);
  const dropped = allowlist.entries
    .filter((e) => e.class === 'NA_DIRECT_DB')
    .reduce((n, e) => n + e.tests.length, 0);
  assert.match(reason, new RegExp(`\\b${dropped} tests\\b`), 'states the real coverage loss');
  assert.match(reason, /privacy and tenancy/i);
  assert.match(reason, /follow-up: a read-only UAT database mode/i);
});

test('every class reason states its real coverage loss and a follow-up', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  for (const name of ['NA_DIRECT_DB', 'NA_PERSONA_SCOPE', 'NA_MULTI_ROLE', 'NA_NO_REALM_USER']) {
    const { reason } = allowlist.classes[name];
    const listed = allowlist.entries
      .filter((e) => e.class === name)
      .reduce((n, e) => n + e.tests.length, 0);
    assert.ok(listed > 0, `${name} has no entries`);
    assert.match(reason, new RegExp(`Coverage lost on UAT: ${listed} tests\\b`), name);
    assert.match(reason, /Follow-up:/, name);
  }
  // A correct UAT refusal is the reason, never a product defect.
  for (const name of ['NA_PERSONA_SCOPE', 'NA_MULTI_ROLE']) {
    assert.match(allowlist.classes[name].reason, /correctly/, name);
  }
});

test('the 6ede559a nightly gaps are listed: health persona, multi-role and missing realm users', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const listed = (spec, cls) =>
    allowlist.entries.filter((e) => e.spec === spec && e.class === cls).flatMap((e) => e.tests);
  assert.equal(listed('63-health-screens-read.spec.ts', 'NA_PERSONA_SCOPE').length, 7);
  assert.equal(listed('a11y-axe.spec.ts', 'NA_MULTI_ROLE').length, 9);
  assert.deepEqual(listed('72-campus-staff-roles.spec.ts', 'NA_NO_REALM_USER'), [
    'a warden reads hostel leaves on screen and through the API, and is denied transport',
    'T-D3 a registrar opens /transport/vehicles, the save is refused with safe copy and nothing is stored',
    'a teacher is denied hostel and transport on screen and at the gateway',
    'a parent is denied hostel and transport on screen and at the gateway',
    'a student is denied hostel and transport on screen and at the gateway',
  ]);
  // Persistent-data collisions and open failures stay in the run.
  assert.ok(!allowlist.entries.some((e) => e.spec === '38-academic-calendar-write-smoke.spec.ts'));
});

test('E3C-N6: the multi-role and actor-identity cases are listed; data and timing fixes stay in the run', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const listed = (spec) => allowlist.entries.filter((e) => e.spec === spec);
  const titles = (spec, cls) =>
    listed(spec)
      .filter((e) => e.class === cls)
      .flatMap((e) => e.tests);
  // 17b:120 signs in super-admin for a SUPER_ADMIN + HEALTH_OFFICER persona: Access denied.
  assert.ok(
    titles('17b-health-counselling-write-smoke.spec.ts', 'NA_MULTI_ROLE').includes(
      'schedules a counselling session via live API',
    ),
  );
  // 67:431 passes up to acknowledgedBy, which is the real realm user, not the persona sub.
  assert.ok(
    titles('67-transport-screens-write.spec.ts', 'NA_SPEC_IDENTITY').includes(
      '/transport/alerts creates a rule, evaluates and acknowledges through its forms',
    ),
  );
  // Fixed in the specs (unique per-run data, cache and hydration waits), so never listed.
  for (const spec of [
    '27-academics-setup-write-smoke.spec.ts',
    '38-academic-calendar-write-smoke.spec.ts',
    '52-staff-hr-write-smoke.spec.ts',
  ]) {
    assert.deepEqual(listed(spec), [], spec);
  }
  const all = allowlist.entries.flatMap((e) => e.tests);
  for (const title of [
    'CRM pages hydrate and persist an enquiry plus a seat row',
    '/staff/[id]/appraisals/new: the appraisal form saves a scored appraisal',
    'S-D3 /staff/substitutions: the assign-substitute form saves a substitution',
  ]) {
    assert.ok(!all.includes(title), title);
  }
});

test('E3C-N4b: spec 113 lists the serial steps that need SQL; W3-W5 run without W1/W2', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const spec = '113-assessments-gradebook-screens-write.spec.ts';
  const steps = allowlist.entries
    .filter((e) => e.spec === spec)
    .flatMap((e) => e.tests.map((t) => `${e.class} ${t.split(' ')[0]}`))
    .sort();
  // W1/W2 create and rename the scheme with the board seed; W6/W7 expect its grade points.
  assert.deepEqual(steps, [
    'NA_DIRECT_DB W1',
    'NA_DIRECT_DB W2',
    'NA_DIRECT_DB W6',
    'NA_DIRECT_DB W7',
  ]);
  // A serial step that stays in the run must not depend on an excluded step's state.
  const src = readFileSync(join(ROOT, 'apps/web/e2e', spec), 'utf8');
  assert.match(src, /if \(hasSqlSetup\(\)\) ensureGradingBoard\(\);/);
  assert.match(src, /if \(!schemeId\) \{\s*\/\/[^\n]*\n\s*const created = await createScheme\(/);
});

test('E3C-N4b: specs whose beforeAll seeds with psql are listed whole, not only their first test', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const count = (spec) =>
    allowlist.entries
      .filter((e) => e.spec === spec && e.class === 'NA_DIRECT_DB')
      .reduce((n, e) => n + e.tests.length, 0);
  // seedReadSet / ensureTenantBBoard run in beforeAll; a failure there fails or skips every test.
  assert.equal(count('112-assessments-gradebook-screens-read.spec.ts'), 9);
  assert.equal(count('114-assessments-gradebook-privacy-tenancy.spec.ts'), 9);
  assert.equal(count('115-assessments-gradebook-defect-fixes.spec.ts'), 2);
  // seedFeesData (tenant A) marks a disbursement paid with psql in beforeAll.
  assert.equal(count('90-fees-screens-read.spec.ts'), 10);
  assert.equal(count('92-fees-privacy-tenancy.spec.ts'), 6);
});

test('validateAllowlist refuses unknown specs, classes, titles and short reasons', () => {
  const specs = ['e2e/a.spec.ts'];
  const src =
    "test('real title', () => {}); for (const p of ['/x'] as const) test(`${p} is clean`, f);" +
    " for (const [r] of [['teacher']] as const) test(`a ${r} is denied`, f);";
  const good = {
    classes: { NA_DIRECT_DB: { reason: 'r'.repeat(130) } },
    entries: [
      {
        spec: 'a.spec.ts',
        class: 'NA_DIRECT_DB',
        tests: ['real title', '/x is clean', 'a teacher is denied'],
      },
    ],
  };
  assert.deepEqual(
    validateAllowlist(good, specs, () => src),
    [],
  );
  const bad = (patch) => validateAllowlist({ ...good, ...patch }, specs, () => src);
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], spec: 'b.spec.ts' }] }), []);
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], class: 'PRODUCT' }] }), []);
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], tests: ['made up'] }] }), []);
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], tests: ['/y is clean'] }] }), []);
  assert.notDeepEqual(
    bad({ entries: [{ ...good.entries[0], tests: ['a parent is denied'] }] }),
    [],
  );
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], tests: ['a  is denied'] }] }), []);
  assert.notDeepEqual(bad({ entries: [{ ...good.entries[0], tests: [] }] }), []);
  assert.notDeepEqual(bad({ classes: { NA_DIRECT_DB: { reason: 'short' } } }), []);
});

test('the exclusion pattern drops exactly the listed tests', () => {
  const allowlist = {
    classes: {},
    entries: [
      { spec: 'a.spec.ts', class: 'NA_DIRECT_DB', tests: ['seeds (SQL) [x]', '/billing is clean'] },
    ],
  };
  const re = new RegExp(grepInvertPattern(allowlist));
  // Playwright's grep title: " <project> <file> <describes...> <title> <tags...>".
  assert.ok(re.test(' chromium a.spec.ts Suite seeds (SQL) [x]'));
  assert.ok(re.test(' chromium a.spec.ts seeds (SQL) [x] @slow'));
  assert.ok(re.test(' chromium a.spec.ts /billing is clean'));
  assert.ok(!re.test(' chromium b.spec.ts Suite seeds (SQL) [x]'), 'other spec');
  assert.ok(!re.test(' chromium a.spec.ts seeds (SQL) [x] and more'), 'longer title');
  assert.ok(!re.test(' chromium a.spec.ts /billing/plans is clean'), 'other route');
  assert.ok(!re.test(' chromium a.spec.ts seeds (SQL) x'), 'metacharacters escaped');
  assert.equal(grepInvertPattern({ classes: {}, entries: [] }), null);
});

test('the plan keeps every nightly spec and excludes only listed tests', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH);
  const specs = nightlySpecs(readFileSync(WORKFLOW, 'utf8'));
  const plan = planRun({ specs, allowlist });
  assert.deepEqual(plan.specs, specs);
  const listed = allowlist.entries.reduce((n, e) => n + e.tests.length, 0);
  assert.equal(plan.excluded.length, listed);
  assert.ok(plan.excluded.every((x) => NA_CLASSES.includes(x.class) && x.reason.length > 0));
});

test('the child env is Keycloak session mode with no HS256 or database credentials', () => {
  const env = childEnv(
    {
      PATH: '/bin',
      JWT_SECRET: 'x',
      CI: '1',
      DATABASE_URL: 'x',
      MIGRATOR_DATABASE_URL: 'x',
      E2E_KEYCLOAK_USERS_FILE: '/sec/uat-users.tsv',
    },
    { baseUrl: 'http://localhost:29080', gatewayUrl: 'http://127.0.0.1:29030' },
  );
  for (const k of ['JWT_SECRET', 'CI', 'DATABASE_URL', 'MIGRATOR_DATABASE_URL']) {
    assert.equal(env[k], undefined, `${k} must not reach Playwright`);
  }
  assert.equal(env.E2E_SESSION_MODE, 'keycloak');
  assert.equal(env.E2E_BACKEND_READY, '1');
  assert.equal(env.E2E_KEYCLOAK_USERS_FILE, '/sec/uat-users.tsv');
  assert.equal(env.PLAYWRIGHT_BASE_URL, 'http://localhost:29080');
  assert.equal(env.E2E_GATEWAY_URL, 'http://127.0.0.1:29030');
  assert.equal(env.NEXT_PUBLIC_GATEWAY_URL, 'http://127.0.0.1:29030');
  assert.match(env.E2E_KEYCLOAK_TENANT_IDS, /e2e-tenant-a=00000000-0000-4000-8000-000000000001/);
});

test('harness users exist for every tenant and role the nightly signs in as', () => {
  const sh = readFileSync(join(ROOT, 'tools/scripts/uatenv/uatenv-keycloak.sh'), 'utf8');
  const block = (name) => {
    const start = sh.indexOf(`${name}=(`);
    assert.ok(start >= 0, `${name} missing`);
    const body = sh.slice(start, sh.indexOf('\n)\n', start));
    return [...body.matchAll(/^\s*"([^"]+)"$/gm)].map((m) => m[1].split('|'));
  };
  const harness = block('E2E_HARNESS_USERS');
  const pairs = harness.map(([, role, slug, tid]) => `${slug}/${tid}/${role}`).sort();
  assert.deepEqual(pairs, [
    'e2e-tenant-a/$TENANT_B_ID/guardian',
    'e2e-tenant-a/$TENANT_B_ID/health_admin',
    'e2e-tenant-a/$TENANT_B_ID/nurse',
    'e2e-tenant-a/$TENANT_B_ID/principal',
    'e2e-tenant-a/$TENANT_B_ID/staff',
    'e2e-tenant-a/$TENANT_B_ID/student',
    'e2e-tenant-a/$TENANT_B_ID/super-admin',
    'e2e-tenant-aa/$TENANT_AA_ID/admin',
    'e2e-tenant-aa/$TENANT_AA_ID/super-admin',
    'e2e-tenant-bb/$TENANT_BB_ID/admin',
    'e2e-tenant-bb/$TENANT_BB_ID/guardian',
    'e2e-tenant-bb/$TENANT_BB_ID/health_admin',
    'e2e-tenant-bb/$TENANT_BB_ID/principal',
    'e2e-tenant-bb/$TENANT_BB_ID/super-admin',
  ]);
  for (const [prefix, , slug] of harness) {
    assert.match(
      prefix,
      new RegExp(`^uat-${slug === 'e2e-tenant-a' ? 'b' : slug.slice(11)}-[a-z-]+$`),
    );
  }
  // The fixture tenants exist in the UAT seed with these ids; the runner maps their slugs.
  const seed = readFileSync(join(ROOT, 'tools/e2e/seed-e2e-tenants.sql'), 'utf8');
  for (const [v, id, slug] of [
    ['TENANT_AA_ID', '00000000-0000-4000-8000-0000000000aa', 'e2e-tenant-aa'],
    ['TENANT_BB_ID', '00000000-0000-4000-8000-0000000000bb', 'e2e-tenant-bb'],
  ]) {
    assert.match(sh, new RegExp(`^${v}=${id}$`, 'm'));
    assert.ok(seed.includes(`'${id}'`) && seed.includes(`'${slug}'`), `${slug} not seeded`);
    assert.ok(
      childEnv({}, { baseUrl: '', gatewayUrl: '' }).E2E_KEYCLOAK_TENANT_IDS.includes(
        `${slug}=${id}`,
      ),
    );
  }
  const roleUsers = block('ROLE_USERS').map(([p]) => p);
  assert.deepEqual(
    harness.filter(([p]) => roleUsers.includes(p)),
    [],
    'no prefix in both lists',
  );
  // Applied and verified like the role users; ROLE_USERS (the AI-test roster) is unchanged.
  assert.match(sh, /for spec in "\$\{ROLE_USERS\[@\]\}" "\$\{E2E_HARNESS_USERS\[@\]\}"; do/);
});

// E3C-N4a (UATENV-D48): the 1-worker nightly drove up to 1,929 gateway requests in one minute
// against a per-user limit of 600, and 723 requests answered 429. UAT raises its own limit;
// the runner refuses to start against a gateway whose limit is below what the run needs.
const runSecrets = (home) =>
  spawnSync('bash', [join(ROOT, 'tools/scripts/uatenv/uatenv-secrets.sh')], {
    env: { PATH: process.env.PATH, HOME: home, UATENV_HOME: home },
    encoding: 'utf8',
  });
const rateLimitLines = (home) =>
  readFileSync(join(home, 'secrets/uatenv.env'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('RATE_LIMIT_MAX_REQUESTS='));

test('UAT sizes its own gateway rate limit for the nightly; production defaults stay 100', () => {
  assert.ok(MIN_GATEWAY_RATE_LIMIT >= 1929 * 1.5, 'headroom over the measured 1,929/min peak');
  for (const [seed, want] of [
    [null, MIN_GATEWAY_RATE_LIMIT],
    ['600', MIN_GATEWAY_RATE_LIMIT], // the earlier UAT default is upgraded in place
    ['5000', 5000], // an operator-chosen value is kept
  ]) {
    const home = mkdtempSync(join(tmpdir(), 'uatenv-rl-'));
    try {
      if (seed) {
        mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
        appendFileSync(join(home, 'secrets/uatenv.env'), `RATE_LIMIT_MAX_REQUESTS=${seed}\n`, {
          mode: 0o600,
        });
      }
      for (let i = 0; i < 2; i++) assert.equal(runSecrets(home).status, 0);
      assert.deepEqual(rateLimitLines(home), [`RATE_LIMIT_MAX_REQUESTS=${want}`], `seed ${seed}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const config = readFileSync(join(ROOT, 'apps/api-gateway/src/config.ts'), 'utf8');
  assert.match(config, /process\.env\['RATE_LIMIT_MAX_REQUESTS'\] \|\| '100'/);
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /RATE_LIMIT_MAX_REQUESTS: \$\{RATE_LIMIT_MAX_REQUESTS:-100\}/);
});

test('rateLimitProblem accepts a sized gateway and names the fix otherwise', () => {
  assert.equal(rateLimitProblem(String(MIN_GATEWAY_RATE_LIMIT)), null);
  assert.equal(rateLimitProblem('10000'), null);
  assert.match(rateLimitProblem('600'), /600 .*RATE_LIMIT_MAX_REQUESTS.*uatenv-secrets\.sh/);
  assert.match(rateLimitProblem(null), /x-ratelimit-limit/);
  assert.match(rateLimitProblem('abc'), /x-ratelimit-limit/);
  assert.equal(rateLimitProblem('600', 500), null, 'UATENV_E2E_MIN_RATE_LIMIT lowers the floor');
});

test('the runner stops before Playwright when the gateway limit is too low', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'x-ratelimit-limit': '600', 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'uatenv-rl-run-'));
  try {
    const child = spawn(
      process.execPath,
      [join(ROOT, 'tools/scripts/uatenv/uatenv-e2e-nightly.mjs')],
      {
        env: {
          PATH: process.env.PATH,
          E2E_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
          UATENV_E2E_OUTPUT: join(out, 'run'),
          UATENV_HOME: out,
        },
      },
    );
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 2, stderr);
    assert.match(stderr, /rate limit 600/);
    assert.ok(!existsSync(join(out, 'run')), 'no Playwright output folder was created');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

test('E3R3-N1: the preflight reads the limit from a path the gateway rate-limits', async () => {
  // AIT-T08-002 (#870) exempts these paths from the limiter, so they send no x-ratelimit-limit.
  const app = readFileSync(join(ROOT, 'apps/api-gateway/src/app.ts'), 'utf8');
  const set = /RATE_LIMIT_EXEMPT_PATHS = new Set\(\[([^\]]*)\]\)/.exec(app);
  assert.ok(set, 'RATE_LIMIT_EXEMPT_PATHS not found in apps/api-gateway/src/app.ts');
  const exempt = new Set([...set[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  assert.ok(exempt.has('/health/live'), 'the exempt set is the one #870 added');
  const requested = [];
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    requested.push(path);
    const headers = { 'content-type': 'application/json' };
    if (!exempt.has(path)) headers['x-ratelimit-limit'] = '600';
    res.writeHead(200, headers);
    res.end('{"status":"ok"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'uatenv-rl-exempt-'));
  try {
    const child = spawn(
      process.execPath,
      [join(ROOT, 'tools/scripts/uatenv/uatenv-e2e-nightly.mjs')],
      {
        env: {
          PATH: process.env.PATH,
          E2E_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
          UATENV_E2E_OUTPUT: join(out, 'run'),
          UATENV_HOME: out,
        },
      },
    );
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 2, stderr);
    assert.match(stderr, /rate limit 600/, 'the runner read the header the gateway sends');
    assert.ok(requested.length > 0, 'the runner probed the gateway');
    assert.deepEqual(
      requested.filter((p) => exempt.has(p)),
      [],
      'no probe on a rate-limit-exempt path',
    );
    assert.ok(!existsSync(join(out, 'run')), 'no Playwright output folder was created');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
