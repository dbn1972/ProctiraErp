#!/usr/bin/env node
/**
 * Playwright nightly against the deployed UAT stack (UAT E3 item 9, UATENV-D28 Keycloak mode).
 *
 * The spec list is the CI `NIGHTLY_SPECS` block of .github/workflows/e2e-backend-ready.yml,
 * read at run time; this runner never edits it or the CI skip lists. Tests that cannot run
 * against a deployed stack are listed, with a reviewed class reason, in
 * uatenv-e2e-not-applicable.json and excluded with one --grep-invert pattern. Everything else
 * runs, including tests that fail because of an open product defect: those are fixed, not
 * listed here.
 *
 * Usage (from the repo root or anywhere):
 *   node tools/scripts/uatenv/uatenv-e2e-nightly.mjs --dry-run      # print the plan only
 *   node tools/scripts/uatenv/uatenv-e2e-nightly.mjs [-- <extra playwright args>]
 *
 * Env (names only; no value is printed):
 *   UATENV_HOME              host folder (default ~/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2)
 *   E2E_KEYCLOAK_USERS_FILE  users TSV (default $UATENV_HOME/secrets/uat-users.tsv, mode 600)
 *   PLAYWRIGHT_BASE_URL      web through the UAT proxy (default http://localhost:29080)
 *   E2E_GATEWAY_URL          gateway loopback (default http://127.0.0.1:29030)
 *   UATENV_E2E_WORKERS       Playwright workers (default 1: more workers race find-or-create
 *                            fixtures on the shared tenant)
 *   UATENV_E2E_OUTPUT        output folder for results (default $UATENV_HOME/evidence/e2e-nightly-<utc>)
 *   UATENV_E2E_MIN_RATE_LIMIT lowest gateway rate limit the run accepts (default MIN_GATEWAY_RATE_LIMIT)
 * JWT_SECRET, CI, DATABASE_URL and MIGRATOR_DATABASE_URL are removed from the Playwright env.
 *
 * Rate limit (E3C-N4a, UATENV-D48): even one worker drives up to ~1,930 gateway requests a
 * minute, mostly as one harness user, and the gateway limits each `<tenant>:<sub>` per minute.
 * UAT sets RATE_LIMIT_MAX_REQUESTS for it (uatenv-secrets.sh; production keeps 100). Before
 * Playwright starts, the runner reads the gateway's x-ratelimit-limit from /health and stops
 * (exit 2) when it is below the floor, instead of failing tests on 429s. /health/live and
 * /health/ready are exempt from the limiter (AIT-T08-002) and send no such header (E3R3-N1).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
export const WORKFLOW_PATH = join(ROOT, '.github/workflows/e2e-backend-ready.yml');
export const ALLOWLIST_PATH = join(HERE, 'uatenv-e2e-not-applicable.json');
export const NA_CLASSES = Object.freeze([
  'NA_DIRECT_DB',
  'NA_CI_SEED_ROWS',
  'NA_SPEC_IDENTITY',
  'NA_PLATFORM_IN_SCHOOL_TENANT',
  'NA_PERSONA_SCOPE',
  'NA_MULTI_ROLE',
  'NA_NO_REALM_USER',
]);
/** UAT tenants the harness signs in to (ids are fixed by the UAT seed; not secrets). */
const UAT_TENANT_IDS = [
  'sunrise-public-school=00000000-0000-4000-8000-00000000a501',
  'e2e-tenant-a=00000000-0000-4000-8000-000000000001',
  'e2e-tenant-aa=00000000-0000-4000-8000-0000000000aa',
  'e2e-tenant-bb=00000000-0000-4000-8000-0000000000bb',
].join(',');
const STRIPPED_ENV = ['JWT_SECRET', 'CI', 'DATABASE_URL', 'MIGRATOR_DATABASE_URL'];
/**
 * Gateway requests per minute per user the 1-worker nightly needs: the 6ede559a run peaked at
 * 1,929 requests in one minute (15:47Z), so 3,000 leaves about 55% headroom. uatenv-secrets.sh
 * writes this value to the UAT stack.
 */
export const MIN_GATEWAY_RATE_LIMIT = 3000;
/**
 * Gateway path the preflight reads x-ratelimit-limit from. It must be rate-limited: the probe
 * paths in RATE_LIMIT_EXEMPT_PATHS (apps/api-gateway/src/app.ts) send no header (E3R3-N1).
 */
const RATE_LIMIT_PROBE_PATH = '/health';

/** Null when the gateway's x-ratelimit-limit is at least `min`, otherwise what to fix. */
export function rateLimitProblem(header, min = MIN_GATEWAY_RATE_LIMIT) {
  const limit = /^\d+$/.test(String(header ?? '').trim()) ? Number(header) : NaN;
  if (!Number.isFinite(limit)) {
    return `the gateway sent no numeric x-ratelimit-limit on ${RATE_LIMIT_PROBE_PATH}; cannot confirm the rate limit`;
  }
  if (limit >= min) return null;
  return (
    `gateway rate limit ${limit} per minute is below the ${min} the nightly needs; set ` +
    `RATE_LIMIT_MAX_REQUESTS (UAT: uatenv-secrets.sh, then redeploy) or lower UATENV_E2E_MIN_RATE_LIMIT`
  );
}

async function gatewayRateLimitHeader(gatewayUrl) {
  const res = await fetch(new URL(RATE_LIMIT_PROBE_PATH, gatewayUrl), {
    signal: AbortSignal.timeout(15_000),
  });
  await res.arrayBuffer();
  return res.headers.get('x-ratelimit-limit');
}

/** The `NIGHTLY_SPECS: >-` folded block of the CI workflow, one spec path per line. */
export function nightlySpecs(workflowText) {
  const lines = workflowText.split('\n');
  const start = lines.findIndex((l) => /^\s*NIGHTLY_SPECS:\s*>-\s*$/.test(l));
  if (start < 0) throw new Error('NIGHTLY_SPECS block not found in the workflow');
  const indent = /^(\s*)/.exec(lines[start])[1].length;
  const specs = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (/^(\s*)/.exec(line)[1].length <= indent) break;
    specs.push(...line.trim().split(/\s+/));
  }
  if (!specs.length) throw new Error('NIGHTLY_SPECS block is empty');
  return specs;
}

export function loadAllowlist(path = ALLOWLIST_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** True when `title` is a literal test title in `src`, or an instance of a `… ${x} …` template. */
function titleInSource(title, src) {
  if (src.includes(`'${title}'`) || src.includes(`"${title}"`) || src.includes(`\`${title}\``)) {
    return true;
  }
  // Generated titles such as `${path} is WCAG 2.1 AA clean` or `a ${roleId} is denied …`
  // over a literal list of values.
  for (const m of src.matchAll(/test\(\s*`([^`$]*)\$\{(\w+)\}([^`$]*)`/g)) {
    const [, prefix, , suffix] = m;
    if (!(prefix || suffix) || title.length <= prefix.length + suffix.length) continue;
    if (title.startsWith(prefix) && title.endsWith(suffix)) {
      const value = title.slice(prefix.length, title.length - suffix.length);
      if (src.includes(`'${value}'`) || src.includes(`"${value}"`)) return true;
    }
  }
  return false;
}

/** Problems in the allowlist (empty when valid). `readSpec(basename)` returns the spec source. */
export function validateAllowlist(allowlist, specs, readSpec) {
  const problems = [];
  const names = new Set(specs.map((s) => s.split('/').pop()));
  for (const [name, c] of Object.entries(allowlist.classes ?? {})) {
    if (!NA_CLASSES.includes(name)) problems.push(`unknown class ${name}`);
    if (typeof c?.reason !== 'string' || c.reason.length < 120) {
      problems.push(`class ${name} needs a reason of at least 120 characters`);
    }
  }
  const seen = new Set();
  for (const [i, e] of (allowlist.entries ?? []).entries()) {
    const at = `entries[${i}] ${e.spec}`;
    if (!names.has(e.spec)) problems.push(`${at}: not a NIGHTLY_SPECS spec`);
    if (!NA_CLASSES.includes(e.class)) problems.push(`${at}: class ${e.class} is not N/A`);
    if (!allowlist.classes?.[e.class]) problems.push(`${at}: class ${e.class} has no reason`);
    if (!Array.isArray(e.tests) || e.tests.length === 0) {
      problems.push(`${at}: list the test titles`);
      continue;
    }
    let src = '';
    try {
      src = names.has(e.spec) ? readSpec(e.spec) : '';
    } catch {
      problems.push(`${at}: spec file not readable`);
    }
    for (const title of e.tests) {
      const key = `${e.spec}\u0000${title}`;
      if (seen.has(key)) problems.push(`${at}: "${title}" listed twice`);
      seen.add(key);
      if (src && !titleInSource(title, src)) problems.push(`${at}: no test titled "${title}"`);
    }
  }
  return problems;
}

/**
 * One --grep-invert pattern for every listed test. Playwright matches it against
 * " <project> <file> <describe…> <title> <tags…>", so each alternative pins the spec file,
 * the whole title and optional trailing tags.
 */
export function grepInvertPattern(allowlist) {
  const alts = [];
  for (const e of allowlist.entries ?? []) {
    for (const title of e.tests) {
      alts.push(`(?:^| )${escapeRe(e.spec)} (?:.* )?${escapeRe(title)}(?: @\\S+)*$`);
    }
  }
  return alts.length ? alts.join('|') : null;
}

export function planRun({ specs, allowlist }) {
  const excluded = [];
  for (const e of allowlist.entries ?? []) {
    for (const title of e.tests) {
      excluded.push({
        spec: e.spec,
        title,
        class: e.class,
        reason: e.note ?? allowlist.classes?.[e.class]?.reason ?? '',
      });
    }
  }
  return { specs: [...specs], excluded, grepInvert: grepInvertPattern(allowlist) };
}

/** Environment for the Playwright child: Keycloak session mode, no HS256 or DB credentials. */
export function childEnv(parent, { baseUrl, gatewayUrl }) {
  const env = { ...parent };
  for (const k of STRIPPED_ENV) delete env[k];
  return {
    ...env,
    E2E_SESSION_MODE: 'keycloak',
    E2E_BACKEND_READY: '1',
    E2E_KEYCLOAK_TENANT_IDS: env.E2E_KEYCLOAK_TENANT_IDS || UAT_TENANT_IDS,
    PLAYWRIGHT_BASE_URL: baseUrl,
    E2E_GATEWAY_URL: gatewayUrl,
    NEXT_PUBLIC_GATEWAY_URL: gatewayUrl,
  };
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const sep = argv.indexOf('--');
  const extra = sep >= 0 ? argv.slice(sep + 1) : [];
  const specs = nightlySpecs(readFileSync(WORKFLOW_PATH, 'utf8'));
  const allowlist = loadAllowlist();
  const problems = validateAllowlist(allowlist, specs, (s) =>
    readFileSync(join(ROOT, 'apps/web/e2e', s), 'utf8'),
  );
  if (problems.length) {
    console.error(`uatenv-e2e-nightly: invalid allowlist:\n  ${problems.join('\n  ')}`);
    return 2;
  }
  const plan = planRun({ specs, allowlist });
  const home =
    process.env.UATENV_HOME ||
    join(homedir(), 'ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, 'Z');
  const output = process.env.UATENV_E2E_OUTPUT || join(home, 'evidence', `e2e-nightly-${stamp}`);
  const workers = process.env.UATENV_E2E_WORKERS || '1';
  const baseUrl = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:29080';
  const gatewayUrl = process.env.E2E_GATEWAY_URL || 'http://127.0.0.1:29030';
  const env = childEnv(process.env, { baseUrl, gatewayUrl });
  env.E2E_KEYCLOAK_USERS_FILE ||= join(home, 'secrets', 'uat-users.tsv');
  env.PLAYWRIGHT_JSON_OUTPUT_FILE = join(output, 'nightly.json');

  const byClass = {};
  for (const x of plan.excluded) byClass[x.class] = (byClass[x.class] ?? 0) + 1;
  console.log(`specs: ${plan.specs.length} (NIGHTLY_SPECS of ${WORKFLOW_PATH})`);
  console.log(`not applicable to a deployed UAT stack: ${plan.excluded.length} tests`);
  for (const [c, n] of Object.entries(byClass)) console.log(`  ${c}: ${n}`);
  if (dryRun) {
    for (const x of plan.excluded) console.log(`  - [${x.class}] ${x.spec} :: ${x.title}`);
    return 0;
  }
  const minRateLimit = Number(process.env.UATENV_E2E_MIN_RATE_LIMIT || MIN_GATEWAY_RATE_LIMIT);
  let rateProblem;
  try {
    rateProblem = rateLimitProblem(await gatewayRateLimitHeader(gatewayUrl), minRateLimit);
  } catch (err) {
    rateProblem = `cannot read the gateway rate limit from ${new URL(RATE_LIMIT_PROBE_PATH, gatewayUrl)}: ${err.message}`;
  }
  if (rateProblem) {
    console.error(`uatenv-e2e-nightly: ${rateProblem}`);
    return 2;
  }
  mkdirSync(output, { recursive: true });
  const args = [
    'exec',
    'playwright',
    'test',
    ...plan.specs,
    '--project=chromium',
    `--workers=${workers}`,
    '--reporter=list,json',
    `--output=${join(output, 'test-results')}`,
    ...(plan.grepInvert ? ['--grep-invert', plan.grepInvert] : []),
    ...extra,
  ];
  console.log(`output: ${output}; workers: ${workers}`);
  const res = spawnSync('pnpm', args, { cwd: join(ROOT, 'apps/web'), env, stdio: 'inherit' });
  return res.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
