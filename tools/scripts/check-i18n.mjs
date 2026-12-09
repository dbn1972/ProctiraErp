#!/usr/bin/env node
/**
 * Locale catalog parity gate (task 60.4 / Design C, Requirement 18 AC 6, 7, 9;
 * PRC-M434).
 *
 * Audits every locale catalog directory in the repository (any
 * `apps/<app>/src/messages/` or `packages/<group>/<pkg>/src/messages/` that
 * holds an `en.json`), compares the key set of each locale catalog against the
 * canonical English (`en.json`) catalog, and exits non-zero if any catalog is
 * missing keys, has extra keys, holds a message that is not valid ICU
 * MessageFormat, or disagrees on ICU arguments.
 *
 * Checks performed against `en.json`:
 *   • Every locale must define every leaf key (no missing keys), except keys
 *     recorded as known translation debt in the baseline (see below).
 *   • Locales may not introduce keys absent from `en.json` (no extra keys).
 *   • Every message (English included) must parse as ICU MessageFormat:
 *     balanced braces, a known argument type, plural/select options that end
 *     in `other`, and valid plural categories.
 *   • The set of ICU argument names ({name}, {count, plural, …}, …) inside
 *     each leaf value must match English exactly. Words inside plural/select
 *     sub-messages (`=0 {No plans}`) are text, not arguments.
 *
 * Baseline (PRC-M434): `tools/scripts/i18n-parity-baseline.json` lists missing
 * keys per catalog directory and locale that existed when the gate was wired
 * into CI (untranslated debt). Only missing keys can be baselined. The gate
 * fails on any missing key that is not listed and on a listed key that is no
 * longer missing, so the baseline can only shrink. `--write-baseline` rewrites
 * it and refuses to add keys when a baseline already exists.
 *
 * CI: `.github/workflows/ci.yml` (runtime-role-gate job) runs
 * `node tools/scripts/check-i18n.mjs`.
 *
 * Usage
 *   node tools/scripts/check-i18n.mjs                    # every catalog dir
 *   node tools/scripts/check-i18n.mjs --json
 *   node tools/scripts/check-i18n.mjs --messages=/abs/path/to/messages
 *   node tools/scripts/check-i18n.mjs --root=/abs/repo --baseline=/abs/file.json
 *   node tools/scripts/check-i18n.mjs --write-baseline
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');
const BASELINE_REL = 'tools/scripts/i18n-parity-baseline.json';
const REFERENCE_LOCALE = 'en';
const SIMPLE_ARGUMENT_TYPES = new Set([
  'number',
  'date',
  'time',
  'spellout',
  'ordinal',
  'duration',
]);
const PLURAL_CATEGORIES = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
/**
 * Recursively flattens a nested message object into a flat map of dotted
 * key paths to leaf strings.
 *
 * @param {unknown} value
 * @param {string} prefix
 * @param {Map<string, string>} out
 */
function flatten(value, prefix, out) {
  if (typeof value === 'string') {
    out.set(prefix, value);
    return;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      const nextPrefix = prefix === '' ? key : `${prefix}.${key}`;
      flatten(child, nextPrefix, out);
    }
    return;
  }
  // Numbers, booleans, arrays, null are not legal message leaves.
  out.set(prefix, `__INVALID_LEAF__:${typeof value}`);
}
/**
 * Parses an ICU MessageFormat string far enough to validate its structure and
 * collect every argument name (top level and inside plural/select options).
 * Apostrophe quoting follows ICU's DOUBLE_OPTIONAL mode used by
 * intl-messageformat: `''` is a literal apostrophe, and an apostrophe starts a
 * quoted literal only before `{`, `}` (or `#` inside plural options).
 *
 * @param {string} message
 * @returns {{ args: Set<string>, errors: string[] }}
 */
export function parseIcuMessage(message) {
  const s = String(message);
  const args = new Set();
  const errors = [];
  let i = 0;
  let aborted = false;
  const fail = (text) => {
    if (!aborted) errors.push(`${text} (offset ${i})`);
    aborted = true;
  };
  const skipWs = () => {
    while (i < s.length && /\s/.test(s[i])) i += 1;
  };
  const match = (re) => re.exec(s.slice(i))?.[0] ?? null;
  function parseMessage(nested, inPlural) {
    while (i < s.length && !aborted) {
      const c = s[i];
      if (c === "'") {
        const next = s[i + 1];
        if (next === "'") {
          i += 2;
          continue;
        }
        if (next === '{' || next === '}' || (inPlural && next === '#')) {
          // Quoted literal runs to the next lone apostrophe (or the end).
          let j = i + 1;
          while (j < s.length) {
            if (s[j] === "'" && s[j + 1] === "'") {
              j += 2;
              continue;
            }
            if (s[j] === "'") break;
            j += 1;
          }
          i = j + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (c === '{') {
        i += 1;
        parseArgument();
        continue;
      }
      if (c === '}') {
        if (nested) return;
        fail('unexpected "}"');
        return;
      }
      i += 1;
    }
    if (nested && !aborted) fail('unterminated option message (missing "}")');
  }
  function parseArgument() {
    skipWs();
    const name = match(/^[^\s,{}#'=]+/);
    if (!name) {
      fail('empty or invalid argument name');
      return;
    }
    i += name.length;
    args.add(name);
    skipWs();
    if (s[i] === '}') {
      i += 1;
      return;
    }
    if (s[i] !== ',') {
      fail(`expected "," or "}" after argument "${name}"`);
      return;
    }
    i += 1;
    skipWs();
    const type = match(/^[a-zA-Z]+/);
    if (!type) {
      fail(`missing type for argument "${name}"`);
      return;
    }
    i += type.length;
    skipWs();
    if (type === 'plural' || type === 'selectordinal' || type === 'select') {
      if (s[i] !== ',') {
        fail(`expected "," after "${type}" in argument "${name}"`);
        return;
      }
      i += 1;
      parseOptions(name, type);
      return;
    }
    if (!SIMPLE_ARGUMENT_TYPES.has(type)) {
      fail(`unknown argument type "${type}" for "${name}"`);
      return;
    }
    if (s[i] === '}') {
      i += 1;
      return;
    }
    if (s[i] !== ',') {
      fail(`expected "," or "}" after type "${type}" in argument "${name}"`);
      return;
    }
    const close = s.indexOf('}', i + 1);
    if (close === -1) {
      fail(`unterminated argument "${name}"`);
      return;
    }
    i = close + 1;
  }
  function parseOptions(name, type) {
    const plural = type !== 'select';
    const selectors = new Set();
    skipWs();
    if (plural && s.startsWith('offset:', i)) {
      i += 'offset:'.length;
      skipWs();
      const offset = match(/^\d+/);
      if (!offset) {
        fail(`invalid offset in argument "${name}"`);
        return;
      }
      i += offset.length;
    }
    for (;;) {
      skipWs();
      if (aborted) return;
      if (i >= s.length) {
        fail(`unterminated ${type} argument "${name}"`);
        return;
      }
      if (s[i] === '}') {
        i += 1;
        break;
      }
      const selector = match(/^(=-?\d+(\.\d+)?|[^\s{}]+)/);
      if (!selector) {
        fail(`invalid option selector in argument "${name}"`);
        return;
      }
      i += selector.length;
      if (plural && !selector.startsWith('=') && !PLURAL_CATEGORIES.has(selector)) {
        fail(`unknown plural category "${selector}" in argument "${name}"`);
        return;
      }
      if (selectors.has(selector)) {
        fail(`duplicate option "${selector}" in argument "${name}"`);
        return;
      }
      selectors.add(selector);
      skipWs();
      if (s[i] !== '{') {
        fail(`expected "{" after option "${selector}" in argument "${name}"`);
        return;
      }
      i += 1;
      parseMessage(true, plural);
      if (aborted) return;
      i += 1; // closing "}" of the option message
    }
    if (!selectors.has('other')) fail(`${type} argument "${name}" has no "other" option`);
  }
  parseMessage(false, false);
  return { args, errors };
}
/**
 * Compare two argument sets and return the symmetric diff.
 *
 * @param {Set<string>} expected
 * @param {Set<string>} actual
 */
function diffPlaceholders(expected, actual) {
  const missing = [...expected].filter((p) => !actual.has(p));
  const extra = [...actual].filter((p) => !expected.has(p));
  return { missing, extra };
}
/**
 * Parse a JSON file and flatten it.
 *
 * @param {string} filePath
 * @returns {Promise<Map<string, string>>}
 */
async function loadCatalog(filePath) {
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const flat = new Map();
  flatten(parsed, '', flat);
  return flat;
}
/** ICU syntax errors for every leaf of one catalog. */
function icuErrors(catalog) {
  const out = [];
  for (const [key, value] of catalog) {
    if (value.startsWith('__INVALID_LEAF__:')) {
      out.push({ key, error: `not a string (${value.slice('__INVALID_LEAF__:'.length)})` });
      continue;
    }
    const { errors } = parseIcuMessage(value);
    for (const error of errors) out.push({ key, error });
  }
  return out;
}
/**
 * Audit every locale catalog under `messagesDir` against the reference
 * locale (`en.json`).
 *
 * @param {string} messagesDir
 * @returns {Promise<{report: object, ok: boolean}>}
 */
export async function checkI18n(messagesDir) {
  const entries = await readdir(messagesDir);
  const localeFiles = entries.filter((name) => name.endsWith('.json')).sort();
  const referenceFile = `${REFERENCE_LOCALE}.json`;
  if (!localeFiles.includes(referenceFile)) {
    throw new Error(`Reference locale ${referenceFile} is missing from ${messagesDir}`);
  }
  const reference = await loadCatalog(join(messagesDir, referenceFile));
  const referenceArgs = new Map(
    [...reference].map(([key, value]) => [key, parseIcuMessage(value).args]),
  );
  const report = {
    messagesDir,
    referenceLocale: REFERENCE_LOCALE,
    referenceKeyCount: reference.size,
    locales: {},
  };
  let ok = true;
  for (const file of localeFiles) {
    const locale = file.replace(/\.json$/, '');
    const catalog = file === referenceFile ? reference : await loadCatalog(join(messagesDir, file));
    const missing = [];
    const extra = [];
    const placeholderMismatches = [];
    const syntaxErrors = icuErrors(catalog);
    if (file !== referenceFile) {
      for (const [key, refArgs] of referenceArgs) {
        if (!catalog.has(key)) {
          missing.push(key);
          continue;
        }
        const diff = diffPlaceholders(refArgs, parseIcuMessage(catalog.get(key)).args);
        if (diff.missing.length > 0 || diff.extra.length > 0) {
          placeholderMismatches.push({ key, ...diff });
        }
      }
      for (const key of catalog.keys()) {
        if (!reference.has(key)) extra.push(key);
      }
    }
    const localeOk =
      missing.length === 0 &&
      extra.length === 0 &&
      placeholderMismatches.length === 0 &&
      syntaxErrors.length === 0;
    report.locales[locale] = {
      keyCount: catalog.size,
      missing,
      extra,
      placeholderMismatches,
      syntaxErrors,
      ok: localeOk,
    };
    if (!localeOk) ok = false;
  }
  return { report, ok };
}
/**
 * Every catalog directory under `root`: `apps/<app>/src/messages` and
 * `packages/<group>/<pkg>/src/messages` that contain an `en.json`.
 *
 * @param {string} root
 * @returns {string[]} repo-relative POSIX paths, sorted
 */
export function discoverCatalogDirs(root) {
  const subdirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
        .map((e) => join(dir, e.name));
    } catch {
      return [];
    }
  };
  const candidates = [
    ...subdirs(join(root, 'apps')),
    ...subdirs(join(root, 'packages')).flatMap(subdirs),
  ].map((dir) => join(dir, 'src', 'messages'));
  return candidates
    .filter((dir) => existsSync(join(dir, `${REFERENCE_LOCALE}.json`)))
    .map((dir) => relative(root, dir).split('\\').join('/'))
    .sort();
}
/** `{ [dir]: { [locale]: { missing: string[] } } }` or `null` when absent. */
async function readBaseline(path) {
  if (!existsSync(path)) return null;
  const doc = JSON.parse(await readFile(path, 'utf8'));
  return doc.catalogs ?? {};
}
/**
 * Applies the missing-key baseline to one directory report. Baselined missing
 * keys are allowed; a baselined key that is no longer missing is stale and
 * fails (the baseline may only shrink).
 *
 * @param {object} report checkI18n report for one directory
 * @param {Record<string, { missing?: string[] }>} dirBaseline
 */
export function applyBaseline(report, dirBaseline = {}) {
  let ok = true;
  for (const [locale, info] of Object.entries(report.locales)) {
    const allowed = new Set(dirBaseline[locale]?.missing ?? []);
    const missing = new Set(info.missing);
    info.baselinedMissing = info.missing.filter((k) => allowed.has(k));
    info.missing = info.missing.filter((k) => !allowed.has(k));
    info.staleBaseline = [...allowed].filter((k) => !missing.has(k)).sort();
    info.ok =
      info.missing.length === 0 &&
      info.extra.length === 0 &&
      info.placeholderMismatches.length === 0 &&
      info.syntaxErrors.length === 0 &&
      info.staleBaseline.length === 0;
    if (!info.ok) ok = false;
  }
  for (const locale of Object.keys(dirBaseline)) {
    if (!report.locales[locale]) {
      report.locales[locale] = {
        keyCount: 0,
        missing: [],
        extra: [],
        placeholderMismatches: [],
        syntaxErrors: [],
        baselinedMissing: [],
        staleBaseline: [...(dirBaseline[locale]?.missing ?? [])].sort(),
        ok: false,
      };
      ok = false;
    }
  }
  return ok;
}
/**
 * Runs the gate over several catalog directories with the baseline applied.
 *
 * @param {{ root: string, dirs: string[], baseline: object | null }} input
 */
export async function checkAll({ root, dirs, baseline }) {
  const reports = [];
  let ok = true;
  for (const dir of dirs) {
    // eslint-disable-next-line no-await-in-loop -- directories are audited in order
    const { report } = await checkI18n(resolve(root, dir));
    report.messagesDir = dir;
    if (!applyBaseline(report, baseline?.[dir] ?? {})) ok = false;
    reports.push(report);
  }
  for (const dir of Object.keys(baseline ?? {})) {
    if (!dirs.includes(dir)) {
      reports.push({
        messagesDir: dir,
        referenceLocale: REFERENCE_LOCALE,
        referenceKeyCount: 0,
        locales: {},
        staleDirectory: true,
      });
      ok = false;
    }
  }
  return { reports, ok };
}
function formatHuman(report) {
  const lines = [];
  lines.push(
    `Locale catalog audit (reference: ${report.referenceLocale}.json, ${report.referenceKeyCount} keys)`,
  );
  lines.push(`Messages dir: ${report.messagesDir}`);
  if (report.staleDirectory) {
    lines.push('✗ baseline names this directory but it has no en.json catalog (remove it)');
  }
  const locales = Object.keys(report.locales).sort();
  for (const locale of locales) {
    const info = report.locales[locale];
    const status = info.ok ? '✓' : '✗';
    const debt = info.baselinedMissing?.length
      ? ` (${info.baselinedMissing.length} baselined missing)`
      : '';
    lines.push(`${status} ${locale}.json — ${info.keyCount} keys${debt}`);
    const list = (title, items, mark) => {
      if (!items || items.length === 0) return;
      lines.push(`    ${title} (${items.length}):`);
      for (const item of items) lines.push(`      ${mark} ${item}`);
    };
    list('missing', info.missing, '-');
    list('extra', info.extra, '+');
    list(
      'stale baseline entries (now translated; remove from the baseline)',
      info.staleBaseline,
      '~',
    );
    list(
      'invalid ICU messages',
      info.syntaxErrors?.map((e) => `${e.key}: ${e.error}`),
      '!',
    );
    list(
      'placeholder mismatches',
      info.placeholderMismatches.map((m) => {
        const parts = [];
        if (m.missing.length > 0) parts.push(`missing {${m.missing.join(', ')}}`);
        if (m.extra.length > 0) parts.push(`extra {${m.extra.join(', ')}}`);
        return `${m.key}: ${parts.join('; ')}`;
      }),
      '!',
    );
  }
  return lines.join('\n');
}
function parseArgs(argv) {
  const args = {
    json: false,
    messages: null,
    root: REPO_ROOT,
    baseline: null,
    writeBaseline: false,
  };
  for (const arg of argv.slice(2)) {
    if (arg === '--json') args.json = true;
    else if (arg === '--write-baseline') args.writeBaseline = true;
    else if (arg.startsWith('--messages=')) args.messages = arg.slice('--messages='.length);
    else if (arg.startsWith('--root=')) args.root = resolve(arg.slice('--root='.length));
    else if (arg.startsWith('--baseline='))
      args.baseline = resolve(arg.slice('--baseline='.length));
    else throw new Error(`unknown argument ${arg}`);
  }
  args.baseline ??= join(args.root, BASELINE_REL);
  return args;
}
async function writeBaselineFile(path, reports, previous) {
  const catalogs = {};
  const growth = [];
  for (const report of reports) {
    for (const [locale, info] of Object.entries(report.locales)) {
      const missing = [...info.missing, ...(info.baselinedMissing ?? [])].sort();
      if (missing.length === 0) continue;
      const before = new Set(previous?.[report.messagesDir]?.[locale]?.missing ?? []);
      for (const key of missing) {
        if (previous !== null && !before.has(key)) {
          growth.push(`${report.messagesDir} ${locale}: ${key}`);
        }
      }
      (catalogs[report.messagesDir] ??= {})[locale] = { missing };
    }
  }
  if (growth.length > 0) {
    console.error('check-i18n: refusing to add missing keys to the baseline:');
    for (const g of growth) console.error(`  ${g}`);
    return 1;
  }
  const doc = {
    $comment:
      'PRC-M434: locale keys missing from non-English catalogs when check:i18n was wired into CI (untranslated debt). Only missing keys can be listed; extra keys, invalid ICU and placeholder drift always fail. Regenerate with `node tools/scripts/check-i18n.mjs --write-baseline`; the list may only shrink.',
    catalogs,
  };
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`check-i18n: baseline written to ${relative(REPO_ROOT, path) || path}`);
  return 0;
}
async function main() {
  const args = parseArgs(process.argv);
  if (args.messages) {
    // Single directory, no baseline (ad-hoc audits and the unit tests).
    const { report, ok } = await checkI18n(resolve(args.messages));
    process.stdout.write(
      args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatHuman(report)}\n`,
    );
    if (!ok) process.exitCode = 1;
    return;
  }
  const dirs = discoverCatalogDirs(args.root);
  if (dirs.length === 0) {
    throw new Error(`no locale catalog directories (*/src/messages/en.json) under ${args.root}`);
  }
  const baseline = await readBaseline(args.baseline);
  const { reports, ok } = await checkAll({ root: args.root, dirs, baseline });
  if (args.writeBaseline) {
    process.exitCode = await writeBaselineFile(args.baseline, reports, baseline);
    return;
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok, catalogs: reports }, null, 2)}\n`);
  } else {
    process.stdout.write(`${reports.map(formatHuman).join('\n\n')}\n`);
    process.stdout.write(`\ncheck-i18n: ${ok ? 'PASS' : 'FAIL'} (${dirs.length} catalog dirs)\n`);
  }
  if (!ok) process.exitCode = 1;
}
const isDirectInvocation = process.argv[1] === __filename;
if (isDirectInvocation) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
