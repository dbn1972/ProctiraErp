/**
 * Contract for the UAT EC2 environment (docs/testing/uat/UAT_ENVIRONMENT.md):
 * loopback-only ports in 29000-29099, limits on every service, Release
 * Dockerfiles, no :latest, proxy routing, realm rendering without dev users or
 * secrets, and the secret-handling rules of the ops scripts.
 *
 *   node --test tools/scripts/uatenv/uatenv-contract.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  UAT_REALM_ROLES,
  corsOrigins,
  hostOptions,
  renderNginxConf,
  renderRealm,
  webOwnedV1Routes,
} from './uatenv-render.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = join(ROOT, 'tools/scripts/uatenv');
const readYaml = (rel) =>
  // Compose merge tags (!override / !reset) are not YAML core tags; the
  // contract only needs the values.
  parse(readFileSync(join(ROOT, rel), 'utf8').replace(/ !(override|reset)\b/g, ''));
const overlay = readYaml('infrastructure/uat-ec2/docker-compose.uatenv.yml');
const base = readYaml('docker-compose.yml');
const scripts = readdirSync(HERE).filter((f) => f.endsWith('.sh'));
const src = (f) => readFileSync(join(HERE, f), 'utf8');

/** Release Dockerfiles per service (tools/scripts/detect-affected-services.mjs docker-config). */
const RELEASE_DOCKERFILES = {
  'api-gateway': ['infrastructure/docker/Dockerfile.api-gateway', undefined],
  'etl-worker': ['infrastructure/docker/Dockerfile.etl-worker', undefined],
  'exam-document-worker': ['workers/exam-document/Dockerfile', undefined],
  web: ['infrastructure/docker/Dockerfile.web', undefined],
  'registration-portal': ['infrastructure/docker/Dockerfile.nextjs-app', 'registration-portal'],
  'public-website': ['infrastructure/docker/Dockerfile.nextjs-app', 'public-website'],
  'admin-console': ['infrastructure/docker/Dockerfile.nextjs-app', 'admin-console'],
  'developer-portal': ['infrastructure/docker/Dockerfile.nextjs-app', 'developer-portal'],
  'install-wizard': ['infrastructure/docker/Dockerfile.nextjs-app', 'install-wizard'],
};

test('overlay covers every base service plus the proxy', () => {
  const names = new Set(Object.keys(overlay.services));
  for (const svc of Object.keys(base.services)) assert.ok(names.has(svc), `overlay misses ${svc}`);
  assert.ok(names.has('proxy'));
});

test('every published port is loopback-bound inside 29000-29099', () => {
  for (const [name, svc] of Object.entries(overlay.services)) {
    for (const p of svc.ports ?? []) {
      const m =
        /^'?\$\{(UATENV_BIND|UATENV_PROXY_BIND):-127\.0\.0\.1\}:(\$\{UATENV_PROXY_PORT:-)?(\d+)\}?:\d+'?$/.exec(
          String(p),
        );
      assert.ok(m, `${name} port ${p} must be \${UATENV_BIND:-127.0.0.1}:<290xx>:<container>`);
      const host = Number(m[3]);
      assert.ok(host >= 29000 && host <= 29099, `${name} host port ${host} outside 29000-29099`);
    }
  }
  assert.deepEqual(overlay.services.redis.ports, []);
  assert.deepEqual(overlay.services.kafka.ports, []);
});

test('no 0.0.0.0 binding and no :latest image in the overlay', () => {
  const text = readFileSync(join(ROOT, 'infrastructure/uat-ec2/docker-compose.uatenv.yml'), 'utf8');
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /0\.0\.0\.0/);
  assert.doesNotMatch(text, /:latest\b/);
});

test('every service has CPU and memory limits and log rotation', () => {
  for (const [name, svc] of Object.entries(overlay.services)) {
    const limits = svc.deploy?.resources?.limits;
    assert.ok(limits?.cpus && limits?.memory, `${name} needs cpus + memory limits`);
    assert.equal(svc.logging?.driver, 'json-file', `${name} needs json-file logging`);
    assert.ok(svc.logging?.options?.['max-size'], `${name} needs log max-size`);
  }
});

test('app images come from the Release Dockerfiles, local tags, never pulled', () => {
  for (const [svc, [dockerfile, appName]] of Object.entries(RELEASE_DOCKERFILES)) {
    const s = overlay.services[svc];
    assert.equal(s.build?.dockerfile, dockerfile, `${svc} dockerfile`);
    assert.equal(s.build?.args?.APP_NAME, appName, `${svc} APP_NAME`);
    assert.equal(s.image, `proctira/${svc}:uatenv-\${UATENV_TAG:?Set UATENV_TAG}`);
    assert.equal(s.pull_policy, 'never');
  }
  for (const svc of ['public-website', 'admin-console', 'developer-portal', 'install-wizard']) {
    assert.deepEqual(overlay.services[svc].profiles, ['secondary'], `${svc} is secondary`);
  }
});

test('the registration portal calls the gateway on the compose network (UATENV-D27)', () => {
  // The portal forwards the tenant host as `Host`; via the proxy that host
  // routes back to the portal, so the shared public GATEWAY_URL must not reach it.
  assert.equal(
    overlay.services['registration-portal'].environment?.GATEWAY_URL,
    'http://api-gateway:3000',
  );
});

test('proxy image is digest-pinned through the env file and keycloak runs in production mode', () => {
  assert.match(overlay.services.proxy.image, /UATENV_PROXY_IMAGE:\?/);
  const secrets = readFileSync(join(HERE, 'uatenv-secrets.sh'), 'utf8');
  assert.match(secrets, /nginx-unprivileged:[\w.-]+@sha256:[0-9a-f]{64}/);
  assert.deepEqual(overlay.services.keycloak.command, ['start', '--import-realm']);
  assert.equal(overlay.services.keycloak.environment.KC_DB, 'postgres');
  assert.equal(overlay.services.keycloak.environment.KC_HEALTH_ENABLED, 'true');
});

test('nginx routing: web-owned /api/v1 routes go to web, the rest of /api/v1 to the gateway', () => {
  const opts = hostOptions({});
  const routes = webOwnedV1Routes(join(ROOT, 'apps/web'));
  assert.ok(routes.length > 0, 'expected web-owned /api/v1 routes');
  const conf = renderNginxConf(opts, routes);
  for (const r of routes) {
    assert.match(
      conf,
      new RegExp(`location = ${r.replace(/\//g, '\\/')} \\{[^}]*proxy_pass \\$up_web;`),
    );
  }
  assert.match(conf, /location \^~ \/api\/v1\/ \{[^}]*proxy_pass \$up_gateway;/);
  assert.match(conf, /listen 29080 default_server;[\s\S]*?return 421;/);
  assert.match(conf, /server_name api\.proctira-uat\.localhost;[\s\S]*?proxy_pass \$up_gateway;/);
  assert.match(conf, /server_name auth\.proctira-uat\.localhost;[\s\S]*?proxy_pass \$up_keycloak;/);
  assert.match(
    conf,
    /server_name e2e-registration\.proctira\.localhost;[\s\S]*?proxy_pass \$up_registration;/,
  );
  assert.ok(
    conf.includes('proxy_redirect ~^http://0\\.0\\.0\\.0:[0-9]+/(.*)$ $scheme://$http_host/$1;'),
    'bind-address redirects are mapped back to the public host',
  );
  assert.doesNotMatch(conf, /listen 29090 ssl/);
  assert.doesNotMatch(conf, /X-Forwarded-Proto \$http_x_forwarded_proto/);
});

test('nginx renders a TLS listener only in public TLS mode with a certificate', () => {
  const tls = { UATENV_TLS_CERT: '/x/cert.pem', UATENV_TLS_KEY: '/x/key.pem' };
  assert.match(
    renderNginxConf(hostOptions({ ...tls, UATENV_PUBLIC_TLS: '1' }), []),
    /listen 29090 ssl default_server;/,
  );
  // Certificate paths alone (public overlay not applied) must not render a
  // listener whose certificate is not mounted.
  assert.doesNotMatch(renderNginxConf(hostOptions(tls), []), /listen 29090/);
  assert.doesNotMatch(
    renderNginxConf(hostOptions({ ...tls, UATENV_PUBLIC_TLS: '0' }), []),
    /listen 29090/,
  );
});

test('nginx renders the loopback UAT TLS listener only with UATENV_UAT_TLS=1 (PR A T2.3)', () => {
  const plain = renderNginxConf(hostOptions({}), []);
  assert.doesNotMatch(plain, /29443/);
  assert.doesNotMatch(plain, /uat-tls/);
  assert.doesNotMatch(renderNginxConf(hostOptions({ UATENV_UAT_TLS: '0' }), []), /29443/);
  const conf = renderNginxConf(hostOptions({ UATENV_UAT_TLS: '1' }), []);
  const blocks = conf.split('\nserver {').slice(1);
  assert.ok(blocks.length >= 8, 'expected every server block');
  for (const block of blocks) {
    assert.match(block, /listen 29080( default_server)?;/, 'HTTP 29080 stays');
    assert.equal((block.match(/listen 29443 ssl/g) ?? []).length, 1);
    assert.match(block, /ssl_certificate \/etc\/nginx\/uat-tls\/proxy\.crt;/);
    assert.match(block, /ssl_certificate_key \/etc\/nginx\/uat-tls\/proxy\.key;/);
    assert.match(block, /ssl_protocols TLSv1\.2 TLSv1\.3;/);
    assert.doesNotMatch(block, /listen 29090/);
  }
  assert.match(conf, /listen 29443 ssl default_server;/);
  // X-Forwarded-Port is the published host port; 29443 is not the public listener.
  assert.match(conf, /map \$server_port \$uatenv_port \{\s*29443 29043;\s*default 29080;/);
  assert.match(conf, /map \$server_port \$uatenv_public_listener \{\s*29090\s+1;\s*default 0;/);
  assert.throws(
    () =>
      hostOptions({
        UATENV_UAT_TLS: '1',
        UATENV_PUBLIC_TLS: '1',
        UATENV_TLS_CERT: '/c',
        UATENV_TLS_KEY: '/k',
      }),
    /exclusive/,
  );
});
test('scratch render overrides change only listen and upstream lines (PR A T2.3)', () => {
  const env = { UATENV_UAT_TLS: '1' };
  const scratchEnv = {
    ...env,
    UATENV_RENDER_HTTP_LISTEN: '127.0.0.1:36080',
    UATENV_RENDER_UAT_TLS_LISTEN: '127.0.0.1:36443',
    UATENV_UAT_TLS_PORT: '36443',
    UATENV_RENDER_UPSTREAMS: JSON.stringify({
      web: 'http://127.0.0.1:36031',
      gateway: 'http://127.0.0.1:36030',
      keycloak: 'http://127.0.0.1:36020',
    }),
  };
  const a = renderNginxConf(hostOptions(env), []).split('\n');
  const b = renderNginxConf(hostOptions(scratchEnv), []).split('\n');
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    assert.match(
      `${a[i]}\n${b[i]}`,
      /^ {4}(listen |set \$up_(web|gateway|keycloak) |29443 29043;)[^\n]*\n {4}(listen 127\.0\.0\.1:|set \$up_|36443 36443;)/,
      `unexpected change: ${a[i]} -> ${b[i]}`,
    );
  }
  assert.ok(b.some((l) => l === '    listen 127.0.0.1:36443 ssl default_server;'));
  for (const bad of [
    { UATENV_RENDER_HTTP_LISTEN: '0.0.0.0:36080' },
    { UATENV_RENDER_UAT_TLS_LISTEN: '36443; include /etc/passwd' },
    { UATENV_RENDER_UPSTREAMS: JSON.stringify({ web: 'http://x:1; return 200' }) },
    { UATENV_RENDER_UPSTREAMS: JSON.stringify({ evil: 'http://x:1' }) },
  ]) {
    assert.throws(() => hostOptions({ ...env, ...bad }), Error, JSON.stringify(bad));
  }
});
test('the proxy overwrites X-Forwarded-For and is the only trusted proxy (SEM-6)', () => {
  const conf = renderNginxConf(hostOptions({}), []);
  assert.match(conf, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.doesNotMatch(conf, /\$proxy_add_x_forwarded_for/);
  assert.equal(
    overlay.services.proxy.networks.proctira.ipv4_address,
    '${UATENV_PROXY_IP:-172.29.90.250}',
  );
  const s = src('uatenv-secrets.sh');
  assert.match(s, /ensure "\$U" UATENV_PROXY_IP 172\.29\.90\.250/);
  assert.match(s, /ensure "\$U" TRUSTED_PROXY_CIDRS "\$\(get "\$U" UATENV_PROXY_IP\)\/32"/);
  assert.doesNotMatch(s, /ensure "\$U" TRUSTED_PROXY_CIDRS "\$\(get "\$U" UATENV_SUBNET\)"/);
});

test('Keycloak /admin and /realms/master are refused on the public listener only (SEM-7)', () => {
  const conf = renderNginxConf(
    hostOptions({ UATENV_PUBLIC_TLS: '1', UATENV_TLS_CERT: '/c', UATENV_TLS_KEY: '/k' }),
    [],
  );
  assert.match(conf, /map \$server_port \$uatenv_public_listener \{\s*29090\s+1;\s*default 0;/);
  const auth = conf.slice(conf.indexOf('server_name auth.proctira-uat.localhost;'));
  const authBlock = auth.slice(0, auth.indexOf('\nserver {'));
  for (const path of ['/admin', '/realms/master']) {
    assert.match(
      authBlock,
      new RegExp(
        `location \\^~ ${path.replace(/\//g, '\\/')} \\{\\s*if \\(\\$uatenv_public_listener\\) \\{\\s*return 403;`,
      ),
      `${path} must be refused on 29090`,
    );
  }
  assert.match(authBlock, /location \/ \{[^}]*proxy_pass \$up_keycloak;/);
});

test('public TLS mode is read from secrets/uatenv.env, not only the shell (SEM-8)', () => {
  const lib = src('uatenv-lib.sh');
  assert.match(lib, /env_file_get "\$UATENV_SEC\/uatenv\.env" UATENV_PUBLIC_TLS/);
  assert.match(src('uatenv-secrets.sh'), /ensure "\$U" UATENV_PUBLIC_TLS 0/);
});

test('every re-render is followed by a proxy recreate (SEM-1)', () => {
  const lib = src('uatenv-lib.sh');
  assert.match(
    lib,
    /uatenv_reload_proxy\(\) \{[^}]*uatenv_compose up -d --no-deps --force-recreate proxy/,
  );
  const redeploy = src('uatenv-redeploy.sh');
  const rollback = redeploy.slice(
    redeploy.indexOf('rollback() {'),
    redeploy.indexOf("trap 'rollback' EXIT"),
  );
  assert.match(
    rollback,
    /uatenv_render_configs "\$PREV_REL"[\s\S]*UATENV_RELEASE="\$PREV_REL" uatenv_reload_proxy/,
    'rollback must reload the proxy with the previous release config',
  );
  const main = redeploy.slice(redeploy.indexOf("trap 'rollback' EXIT"));
  assert.match(
    main,
    /up -d --remove-orphans[^\n]*proxy\nuatenv_reload_proxy\nwait_healthy/,
    'redeploy must reload the proxy before the health wait',
  );
  assert.match(src('uatenv-deploy.sh'), /up -d "\$\{APPS\[@\]\}" proxy\n\s*uatenv_reload_proxy\n/);
});

test('a failed reset reports the stopped apps and the recovery command (SEM-10)', () => {
  const reset = src('uatenv-reset-data.sh');
  const trapAt = reset.indexOf('trap on_exit EXIT');
  assert.ok(trapAt > 0, 'reset sets an EXIT trap');
  assert.ok(trapAt < reset.indexOf('uatenv_compose stop'), 'trap is set before the apps stop');
  assert.ok(
    trapAt > reset.indexOf('confirm_typed'),
    'an aborted confirmation prints no recovery hint',
  );
  assert.match(reset, /RESET FAILED[\s\S]*re-run: bash \$0/);
  assert.match(reset, /RESET_DONE=1\nuatenv_log "reset complete"/);
});

test('the backup waits for Postgres before dumping (boot catch-up, SEM-12)', () => {
  const backup = src('uatenv-backup.sh');
  assert.ok(
    backup.indexOf('pg_isready -q -h 127.0.0.1 -p 29010') < backup.indexOf('pg-backup.sh"'),
    'pg_isready wait precedes the dump',
  );
  const unit = readFileSync(
    join(ROOT, 'infrastructure/uat-ec2/systemd/proctira-uatenv-backup.service.in'),
    'utf8',
  );
  assert.doesNotMatch(
    unit,
    /^After=docker\.service/m,
    'user units cannot order after docker.service',
  );
});

test('CORS origins cover the tenant and platform hosts', () => {
  const origins = corsOrigins(hostOptions({}));
  assert.ok(origins.includes('http://sunrise-public-school.proctira.localhost:29080'));
  assert.ok(origins.includes('http://e2e-tenant-a.proctira.localhost:29080'));
  assert.ok(origins.includes('http://api.proctira-uat.localhost:29080'));
  assert.ok(!origins.some((o) => o.includes('*')));
});

test('rendered realm drops committed users and the dev secret, adds the UAT roles', () => {
  const realm = JSON.parse(readFileSync(join(ROOT, 'infra/keycloak/proctira-realm.json'), 'utf8'));
  const secret = 'a'.repeat(64);
  const out = renderRealm(realm, hostOptions({}), secret);
  assert.equal(out.users, undefined);
  assert.equal(out.bruteForceProtected, true);
  // PR A T1.10 / SR-A5: without the emulators' SMTP sink, forgot-password is off and
  // smtpServer is explicitly empty (so the realm PUT clears it).
  assert.equal(out.resetPasswordAllowed, false);
  assert.deepEqual(out.smtpServer, {});
  const client = out.clients.find((c) => c.clientId === 'proctira-gateway');
  assert.equal(client.secret, secret);
  assert.deepEqual(client.redirectUris, [
    'http://api.proctira-uat.localhost:29080/api/v1/auth/callback',
  ]);
  assert.ok(!client.webOrigins.includes('+'));
  const roles = out.roles.realm.map((r) => r.name);
  for (const r of UAT_REALM_ROLES) assert.ok(roles.includes(r), `missing role ${r}`);
  assert.doesNotMatch(JSON.stringify(out), /proctira-gateway-dev-secret|india-admin/);
  assert.throws(() => renderRealm(realm, hostOptions({}), 'proctira-gateway-dev-secret'));
  assert.throws(() => renderRealm(realm, hostOptions({}), ''));
});

/** ROLE_USERS rows of uatenv-keycloak.sh: [prefix, role, slug, tenantId, displayName]. */
function roleUsers() {
  const s = src('uatenv-keycloak.sh');
  const block = s.slice(s.indexOf('ROLE_USERS=('), s.indexOf('\n)\n', s.indexOf('ROLE_USERS=(')));
  return [...block.matchAll(/^\s*"([^"]+)"$/gm)].map((m) => m[1].split('|'));
}
test('every UAT role user holds a rendered realm role (UATENV-D23, UATENV-D26)', () => {
  const users = roleUsers();
  assert.ok(users.length >= 17, `expected the full UAT roster, got ${users.length}`);
  for (const [prefix, role] of users) {
    assert.ok(UAT_REALM_ROLES.includes(role), `${prefix} role ${role} is not in UAT_REALM_ROLES`);
  }
  const byPrefix = Object.fromEntries(users.map((u) => [u[0], u]));
  // D26: a tenant-wide health administrator in the Sunrise tenant.
  assert.deepEqual(byPrefix['uat-health-admin'].slice(1, 4), [
    'health_admin',
    'sunrise-public-school',
    '$SUNRISE_ID',
  ]);
  // D23: a platform operator whose tenant claim is the console's platform tenant.
  assert.deepEqual(byPrefix['uat-platform-operator'].slice(1, 4), [
    'platform_admin',
    '$PLATFORM_TENANT',
    '$PLATFORM_TENANT',
  ]);
  const consoleTenant = /PLATFORM_TENANT_ID = '([^']+)'/.exec(
    readFileSync(join(ROOT, 'apps/admin-console/src/lib/auth/verified-token.ts'), 'utf8'),
  )?.[1];
  assert.match(src('uatenv-keycloak.sh'), new RegExp(`^PLATFORM_TENANT=${consoleTenant}$`, 'm'));
  // Only the platform operator is outside a school tenant.
  assert.deepEqual(
    users.filter((u) => u[2] === '$PLATFORM_TENANT').map((u) => u[0]),
    ['uat-platform-operator'],
  );
});
test('UAT detail records (UATENV-D17) are guarded and never a production seed', () => {
  const sqlFile = 'uatenv-detail-records.sql';
  const sql = src(sqlFile);
  // The guard is the first statement of the transaction and raises without the GUC.
  const afterBegin = sql.slice(sql.indexOf('\nBEGIN;\n') + '\nBEGIN;\n'.length);
  assert.match(
    afterBegin,
    /^DO \$\$\nBEGIN\n {2}IF current_setting\('proctira\.allow_uat_seed', true\) IS DISTINCT FROM 'on' THEN\n {4}RAISE EXCEPTION/,
  );
  // Only the UAT wrapper sets the guard, for one psql call.
  const code = (f) => src(f).replace(/^\s*#.*$/gm, '');
  const setters = scripts.filter((f) => /allow_uat_seed=on/.test(code(f)));
  assert.deepEqual(setters, ['uatenv-seed-detail-records.sh']);
  assert.match(
    src('uatenv-seed-detail-records.sh'),
    /PGOPTIONS='-c proctira\.allow_uat_seed=on' \\\n {2}uatenv_psql "\$MIGRATOR_DATABASE_URL" -q -f "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/uatenv-detail-records\.sql"/,
  );
  assert.match(
    src('uatenv-seed.sh'),
    /bash "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/uatenv-seed-detail-records\.sh"/,
  );
  // Every fixed id carries the D17 (or D39) marker and writes only the Sunrise tenant.
  const ids = [...sql.matchAll(/'(00000000-0000-4000-8000-[0-9a-f]{12})'/g)].map((m) => m[1]);
  const isOwn = (id) => id.includes('-00000d17') || id.includes('-00000d39');
  const own = ids.filter((id) => id.includes('-00000d17'));
  assert.ok(own.length >= 9, 'expected the D17 record ids');
  assert.deepEqual(
    [...new Set(ids.filter((id) => !isOwn(id)))].sort(),
    [
      '00000000-0000-4000-8000-00000000a501',
      '00000000-0000-4000-8000-00000000a531',
      '00000000-0000-4000-8000-00000000a541',
      '00000000-0000-4000-8000-00000000a551',
      '00000000-0000-4000-8000-00000000a562',
      '00000000-0000-4000-8000-00000000a572',
      '00000000-0000-4000-8000-00000000a581',
      '00000000-0000-4000-8000-00000000a591',
      '00000000-0000-4000-8000-00000000a5b1',
    ],
    'only Sunrise demo ids may be referenced',
  );
  assert.doesNotMatch(sql, /set_config\('app\.platform_admin'/, 'no platform-admin RLS escape');
  // Nothing under the production seed and migration paths knows about it.
  const walk = (dir) =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    );
  const prodFiles = [
    ...walk('db'),
    'tools/scripts/apply-sql.sh',
    'tools/scripts/run-target-database-migrations.sh',
    'tools/scripts/run-e2e-backend-ready.sh',
  ];
  for (const rel of prodFiles) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(
      text,
      /uatenv-detail-records|allow_uat_seed|-00000d17|-00000d39|uat-teacher@/,
      `${rel} references UAT data`,
    );
  }
});
test('uat-teacher is linked to a UAT staff row with ACTIVE class assignments (UATENV-D39)', () => {
  const STAFF = '00000000-0000-4000-8000-00000d390001';
  // 1. UAT-only seed (guarded file above): the staff row and its ACTIVE class assignments.
  const sql = src('uatenv-detail-records.sql');
  const at = sql.indexOf('\n-- UATENV-D39');
  assert.ok(at > 0, 'uatenv-detail-records.sql has a UATENV-D39 section');
  assert.ok(at < sql.lastIndexOf('\nCOMMIT;'), 'inside the guarded transaction');
  const d39 = sql.slice(at, sql.lastIndexOf('\nCOMMIT;'));
  assert.match(d39, new RegExp(`INSERT INTO staff \\([^)]*\\)\\nVALUES \\(\\n {2}'${STAFF}',`));
  const rows = [
    ...d39.matchAll(/^ {4}\('(00000000-0000-4000-8000-00000d3900\d\d)', ([^\n]+)\),?$/gm),
  ];
  assert.equal(rows.length, 2, 'two class assignments');
  for (const [, , rest] of rows) assert.match(rest, /, '(class_teacher|teacher)'$/);
  assert.match(d39, /uuid_generate_v5\([^)]*'sunrise-class-mv-7-A'\)/, 'class 7-A (Mayur Vihar)');
  assert.match(d39, /'00000000-0000-4000-8000-00000000a562'::uuid/, 'class 9-B (portal student)');
  assert.match(
    d39,
    new RegExp(
      `SELECT a\\.id::uuid, '00000000-0000-4000-8000-00000000a501', '${STAFF}',\\s+'00000000-0000-4000-8000-00000000a551'[^;]*'ACTIVE'`,
    ),
  );
  // A re-seed restores the assignments the PRC-M172 lookup needs.
  assert.match(d39, /ON CONFLICT \(id\) DO UPDATE\s+SET status = 'ACTIVE', end_date = NULL/);
  assert.match(d39, /RAISE EXCEPTION 'UAT teacher staff row/);
  // 2. Provisioning: uat-teacher signs in once, then its local id is set on that row only.
  const link = src('uatenv-link-portal-users.sh');
  assert.match(link, /for prefix in \([^)]*"uat-teacher@"/);
  assert.match(link, /'uat-teacher@proctira-uat\.test'/);
  const staffUpdates = [...link.matchAll(/UPDATE staff\b[\s\S]*?;/g)].map((m) => m[0]);
  // Two named staff updates: the teacher row here, the nurse row (AIT-T12-001, test below).
  assert.equal(staffUpdates.length, 2, 'two staff updates (teacher, nurse)');
  const teacherUpdate = staffUpdates.find((u) => u.includes(`s.id = '${STAFF}'`));
  assert.ok(teacherUpdate, 'teacher staff update');
  assert.match(teacherUpdate, /SET user_id = /);
  assert.match(teacherUpdate, /p\.email = 'uat-teacher@proctira-uat\.test'/);
  assert.match(teacherUpdate, /s\.tenant_id = :'tenant_id'::uuid/);
  const nurseUpdate = staffUpdates.find((u) =>
    u.includes("s.id = '00000000-0000-4000-8000-00000d390101'"),
  );
  assert.ok(nurseUpdate, 'nurse staff update');
  assert.match(nurseUpdate, /SET user_id = p\.user_id::uuid/);
  assert.match(nurseUpdate, /jsonb_build_object\('userId', p\.user_id\)/);
  assert.match(nurseUpdate, /p\.email = 'uat-nurse@proctira-uat\.test'/);
  assert.match(nurseUpdate, /s\.tenant_id = :'tenant_id'::uuid/);
  // The script proves the PRC-M172 predicate (staff.user_id + ACTIVE, current class assignment).
  assert.match(link, /RAISE EXCEPTION 'uat-teacher has no ACTIVE class assignment/);
  assert.match(link, /a\.status = 'ACTIVE'[\s\S]*a\.class_id IS NOT NULL/);
  // 3. Every path that (re)creates the data runs the link step after the apps are healthy.
  assert.match(src('uatenv-deploy.sh'), /bash "\$TOOLS\/uatenv-link-portal-users\.sh"/);
  assert.match(src('uatenv-reset-data.sh'), /uatenv-link-portal-users\.sh/);
});
test('uat-nurse is linked to a UAT staff row with an ACTIVE Mayur Vihar assignment (AIT-T12-001)', () => {
  const STAFF = '00000000-0000-4000-8000-00000d390101';
  const ASSIGNMENT = '00000000-0000-4000-8000-00000d390111';
  const SCHOOL = '00000000-0000-4000-8000-00000000a551';
  // 1. UAT-only seed (guarded file, inside the transaction): staff row + school assignment.
  const sql = src('uatenv-detail-records.sql');
  const at = sql.indexOf('\n-- UATENV-D39 (AIT-T12-001)');
  assert.ok(at > 0, 'uatenv-detail-records.sql has the AIT-T12-001 nurse section');
  assert.ok(at > sql.indexOf('\n-- UATENV-D39:'), 'after the teacher section');
  assert.ok(at < sql.lastIndexOf('\nCOMMIT;'), 'inside the guarded transaction');
  const nurse = sql.slice(at, sql.lastIndexOf('\nCOMMIT;'));
  assert.match(nurse, new RegExp(`INSERT INTO staff \\([^)]*\\)\\nVALUES \\(\\n {2}'${STAFF}',`));
  assert.match(nurse, /'00000000-0000-4000-8000-00000000a501',\n {2}'UAT',\n {2}'Nurse',/);
  assert.match(
    nurse,
    new RegExp(
      `INSERT INTO staff_assignments \\([^)]*\\)\\nVALUES \\(\\n {2}'${ASSIGNMENT}',\\n {2}'00000000-0000-4000-8000-00000000a501',\\n {2}'${STAFF}',\\n {2}'${SCHOOL}',\\n {2}NULL,\\n {2}NULL,\\n {2}'school_nurse',\\n {2}100,\\n {2}DATE '2026-04-01',\\n {2}'ACTIVE'\\n\\)`,
    ),
  );
  // A re-seed restores the staff row and the assignment the health scope lookup needs.
  assert.match(nurse, /ON CONFLICT \(id\) DO UPDATE\s+SET deleted_at = NULL/);
  assert.match(nurse, /ON CONFLICT \(id\) DO UPDATE\s+SET status = 'ACTIVE', end_date = NULL/);
  assert.match(
    nurse,
    /RAISE EXCEPTION 'UAT nurse staff row % has % ACTIVE institution assignment\(s\), expected 1 \(Mayur Vihar\)'/,
  );
  assert.match(nurse, /RAISE NOTICE 'uat nurse staff row: ACTIVE institution assignments=%'/);
  // 2. Provisioning: uat-nurse signs in once, then its local id is set on that row only
  //    (column and custom_data.userId, which the health package reads).
  const link = src('uatenv-link-portal-users.sh');
  assert.match(link, /for prefix in \([^)]*"uat-nurse@"/);
  assert.match(link, /'uat-nurse@proctira-uat\.test'/);
  assert.match(link, /WHERE user_id IS NOT NULL\) <> 4 THEN/);
  assert.match(
    link,
    /RAISE EXCEPTION 'UAT nurse staff row missing: run uatenv-seed-detail-records\.sh first'/,
  );
  assert.match(
    link,
    /RAISE EXCEPTION 'uat-nurse has no ACTIVE institution assignment/,
    'the script proves the nurse health scope',
  );
  assert.match(link, new RegExp(`a\\.institution_id = '${SCHOOL}'`));
  assert.match(link, /s\.custom_data->>'userId' = p\.user_id/);
  assert.match(link, /'nurse staff links: ' \|\| count\(\*\)/);
});
test('ops scripts never enable xtrace', () => {
  for (const f of scripts) assert.doesNotMatch(src(f), /^\s*set -[a-z]*x/m, `${f} uses set -x`);
});

test('reset and teardown require a typed confirmation; teardown is never called by another script', () => {
  assert.match(src('uatenv-reset-data.sh'), /confirm_typed proctira-uatenv/);
  assert.match(src('uatenv-teardown.sh'), /confirm_typed proctira-uatenv/);
  assert.match(src('uatenv-teardown.sh'), /confirm_typed delete-volumes/);
  for (const f of scripts.filter((s) => s !== 'uatenv-teardown.sh')) {
    assert.doesNotMatch(src(f), /uatenv-teardown\.sh/, `${f} must not call teardown`);
  }
  for (const unit of ['proctira-uatenv-backup.service.in', 'proctira-uatenv-backup.timer.in']) {
    const text = readFileSync(join(ROOT, 'infrastructure/uat-ec2/systemd', unit), 'utf8');
    assert.doesNotMatch(text, /teardown|reset-data/);
  }
});

test('docker is only reached through uatenv_compose or for proctira-uatenv objects', () => {
  for (const f of scripts) {
    for (const line of src(f).split('\n')) {
      const code = line.replace(/#.*$/, '');
      // A docker command: at line start, after $( | && ; or xargs -r.
      if (!/(^|\$\(|\||&&|;|xargs -r)\s*docker\s+(?!compose\b)/.test(code)) continue;
      assert.match(
        code,
        /docker (inspect|ps|image ls|image rm|image inspect|build)\b|docker run --rm --name "\$UATENV_PROJECT-probe-|docker compose/,
        `${f}: unexpected docker call: ${line.trim()}`,
      );
    }
    assert.doesNotMatch(
      src(f),
      /docker (rm|stop|restart|kill|volume rm|network rm|system prune)\b/,
    );
  }
});

test('credential variables have no :- defaults in the ops scripts (PRC-L183)', () => {
  const credential = /\$\{[A-Z_]*(PASSWORD|SECRET|TOKEN|DATABASE_URL|REDIS_URL|RABBITMQ_URL):-/;
  for (const f of scripts) {
    const offenders = src(f)
      .split('\n')
      .filter((l) => credential.test(l));
    assert.deepEqual(offenders, [], `${f} has credential defaults`);
  }
});

test('secrets are generated, never echoed, and gateway.env holds no operator credential', () => {
  const s = src('uatenv-secrets.sh');
  assert.match(s, /openssl rand/);
  assert.doesNotMatch(s, /echo .*\$\(get /);
  const gatewayKeys = [...s.matchAll(/ensure "\$G" ([A-Z_]+)/g)].map((m) => m[1]);
  for (const k of [
    'BOOTSTRAP_DATABASE_URL',
    'MIGRATOR_DATABASE_URL',
    'BACKUP_DATABASE_URL',
    'MIGRATOR_PASSWORD',
    'POSTGRES_PASSWORD',
  ]) {
    assert.ok(!gatewayKeys.includes(k), `gateway.env must not carry ${k}`);
  }
});
test('X3 Keycloak admin client: gateway-only keys, view-users + manage-users only (D-UFG-08)', () => {
  const s = src('uatenv-secrets.sh');
  const keysIn = (file) =>
    [...s.matchAll(new RegExp(`ensure "\\$${file}" ([A-Z_]+)`, 'g'))].map((m) => m[1]);
  for (const k of [
    'KEYCLOAK_ADMIN_URL',
    'KEYCLOAK_ADMIN_CLIENT_ID',
    'KEYCLOAK_ADMIN_CLIENT_SECRET',
  ]) {
    assert.ok(keysIn('G').includes(k), `${k} must be a gateway.env key`);
    assert.ok(!keysIn('U').includes(k), `${k} must not be in uatenv.env`);
    assert.ok(!keysIn('O').includes(k), `${k} must not be in ops.env`);
  }
  assert.match(s, /ensure "\$G" KEYCLOAK_ADMIN_URL http:\/\/keycloak:8080$/m);
  assert.match(s, /ensure "\$G" KEYCLOAK_ADMIN_CLIENT_SECRET "\$\(hex 32\)"$/m);
  const kc = src('uatenv-keycloak.sh');
  assert.match(kc, /^ADMIN_API_ROLES=\(view-users manage-users\)$/m);
  assert.match(kc, /"serviceAccountsEnabled": True/);
  for (const flow of ['standardFlowEnabled', 'implicitFlowEnabled', 'directAccessGrantsEnabled']) {
    assert.match(kc, new RegExp(`"${flow}": False`), flow);
  }
  assert.match(kc, /"publicClient": False/);
  // Keycloak 26.8+: admin REST needs the kc-admin-api scope in the service-account token.
  assert.match(kc, /default-client-scopes\/\$scope/);
  // The secret is read from gateway.env inside python, never passed on argv or echoed.
  assert.doesNotMatch(
    kc,
    /KEYCLOAK_ADMIN_CLIENT_SECRET"?\s*\$|echo .*KEYCLOAK_ADMIN_CLIENT_SECRET/,
  );
  assert.match(kc, /apply_realm_deltas\n\s+apply_admin_api_client\n\s+apply_users/);
});

test('X3 B1: the BFF client-IP key is generated once and reaches web and api-gateway only', () => {
  const s = src('uatenv-secrets.sh');
  assert.match(s, /^ensure "\$U" BFF_CLIENT_IP_HMAC_KEY "\$\(hex 32\)"$/m);
  assert.doesNotMatch(s, /ensure "\$[GO]" BFF_CLIENT_IP_HMAC_KEY/);
  const overlay = readFileSync(
    join(ROOT, 'infrastructure/uat-ec2/docker-compose.uatenv.yml'),
    'utf8',
  );
  const services = [
    ...overlay.matchAll(/^ {2}([a-z][a-z0-9-]*):\n([\s\S]*?)(?=^ {2}[a-z][a-z0-9-]*:\n|^[a-z])/gm),
  ];
  const withKey = services
    .filter(([, , body]) => /BFF_CLIENT_IP_HMAC_KEY: \$\{BFF_CLIENT_IP_HMAC_KEY:\?/.test(body))
    .map(([, name]) => name)
    .sort();
  assert.deepEqual(withKey, ['api-gateway', 'web']);
});

test('UAT_ENVIRONMENT.md and the release plan E3 row agree on commit, status and counts', () => {
  assertE3DocsAgree(
    readFileSync(join(ROOT, 'docs/testing/uat/UAT_ENVIRONMENT.md'), 'utf8'),
    readFileSync(join(ROOT, 'docs/testing/uat/UAT_RELEASE_PLAN.md'), 'utf8'),
  );
});
test('the E3 docs check counts FAIL rows and refuses PASSED while an item FAILed', () => {
  const docs = (e3, counts, results) => [
    [
      `Status: deployed and smoke-tested on commit \`abcdef12\` (x). Release-plan row E3 is **${e3}** (${counts}); see below.`,
      '| Commit        | `abcdef1234567890abcdef1234567890abcdef12` (x) |',
      '| Image tag     | `uatenv-abcdef123456`, deployed x |',
      '### E3 items on `abcdef12` (x)',
      ...results.map(([id, r]) => `| ${id}   | item | **${r}** | x |`),
      '### Earlier E3 run',
    ].join('\n'),
    `| E3  | Deploy to UAT and smoke test | ${e3} on abcdef12 (${counts}; x) | next |`,
  ];
  const rows = [
    ['1', 'MET'],
    ['9', 'FAIL'],
    ['X1', 'MET (emulated)'],
    ['X2', 'FAIL'],
    ['X5', 'EXTERNALLY_BLOCKED'],
  ];
  assertE3DocsAgree(...docs('PARTIAL', 'MET 2, FAIL 2, UNMET 0, EXTERNALLY_BLOCKED 1', rows));
  // Leaving the FAIL rows out of the counts, or claiming PASSED with them, must fail.
  assert.throws(() =>
    assertE3DocsAgree(...docs('PARTIAL', 'MET 2, FAIL 0, UNMET 0, EXTERNALLY_BLOCKED 1', rows)),
  );
  assert.throws(
    () =>
      assertE3DocsAgree(...docs('PASSED', 'MET 2, FAIL 2, UNMET 0, EXTERNALLY_BLOCKED 1', rows)),
    /PASSED with failed or unmet items/,
  );
  // A result word outside the four allowed ones is refused.
  assert.throws(
    () =>
      assertE3DocsAgree(
        ...docs('PARTIAL', 'MET 2, FAIL 2, UNMET 0, EXTERNALLY_BLOCKED 1', [
          ...rows,
          ['X3', 'DONE'],
        ]),
      ),
    /result DONE/,
  );
  assertE3DocsAgree(
    ...docs('PASSED', 'MET 2, FAIL 0, UNMET 0, EXTERNALLY_BLOCKED 1', [
      ['1', 'MET'],
      ['X1', 'MET (emulated)'],
      ['X5', 'EXTERNALLY_BLOCKED'],
    ]),
  );
});
function assertE3DocsAgree(env, plan) {
  const status =
    /^Status: deployed and smoke-tested on commit `([0-9a-f]{8})`.*Release-plan row E3 is \*\*([A-Z_]+)\*\* \((MET \d+, FAIL \d+, UNMET \d+, EXTERNALLY_BLOCKED \d+)\)/m.exec(
      env,
    );
  assert.ok(status, 'status line names the commit, the E3 status and the item counts');
  const [, sha, e3, counts] = status;
  const commit = /^\| Commit +\| `([0-9a-f]{40})`/m.exec(env)?.[1] ?? '';
  assert.ok(commit.startsWith(sha), `"Deployed commit" table names ${sha}`);
  assert.match(env, new RegExp(`^\\| Image tag +\\| \`uatenv-${commit.slice(0, 12)}\``, 'm'));
  const row = /^\| E3 +\| [^|]+\| ([A-Z_]+) on ([0-9a-f]{8})\b([^|]*)\|/m.exec(plan);
  assert.ok(row, 'release plan has an E3 row');
  assert.deepEqual([row[1], row[2]], [e3, sha], 'E3 row status and commit');
  assert.ok(row[3].includes(counts), `E3 row carries "${counts}"`);
  // The E3 items table of this commit must add up to the counts above.
  const section = env.split(`### E3 items on \`${sha}\``)[1]?.split('\n### ')[0];
  assert.ok(section, `"### E3 items on \`${sha}\`" section exists`);
  const results = [...section.matchAll(/^\| [0-9X]+ +\|[^|]+\| \*\*([A-Z_]+)/gm)].map((m) => m[1]);
  // "MET (emulated)" counts as MET; any other result word is refused, so no row drops out.
  for (const r of results) {
    assert.ok(
      ['MET', 'FAIL', 'UNMET', 'EXTERNALLY_BLOCKED'].includes(r),
      `E3 item result ${r} is not MET, FAIL, UNMET or EXTERNALLY_BLOCKED`,
    );
  }
  const n = (r) => results.filter((x) => x === r).length;
  assert.equal(
    `MET ${n('MET')}, FAIL ${n('FAIL')}, UNMET ${n('UNMET')}, EXTERNALLY_BLOCKED ${n('EXTERNALLY_BLOCKED')}`,
    counts,
  );
  // E3 is PASSED only when every non-owner item is met.
  if (e3 === 'PASSED') {
    assert.equal(n('FAIL') + n('UNMET'), 0, 'PASSED with failed or unmet items');
  }
}
