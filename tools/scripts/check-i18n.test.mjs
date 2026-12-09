/**
 * PRC-L387 — check-i18n.mjs (locale catalog parity) must fail on a missing
 * locale key, an extra key, or a dropped ICU placeholder, and pass on parity.
 * Uses temp catalogs via --messages=; the real catalogs are not touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = resolve(dirname(fileURLToPath(import.meta.url)), 'check-i18n.mjs');

const EN = { nav: { home: 'Home', greet: 'Hello {name}' }, title: 'Proctira' };

function run(catalogs) {
  const dir = mkdtempSync(join(tmpdir(), 'l387-i18n-'));
  try {
    for (const [locale, body] of Object.entries(catalogs)) {
      writeFileSync(join(dir, `${locale}.json`), JSON.stringify(body));
    }
    return spawnSync(process.execPath, [script, `--messages=${dir}`, '--json'], {
      encoding: 'utf8',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('matching catalogs pass', () => {
  const r = run({
    en: EN,
    hi: { nav: { home: 'घर', greet: 'नमस्ते {name}' }, title: 'प्रोक्टिरा' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('absent locale key fails', () => {
  const r = run({ en: EN, hi: { nav: { home: 'घर' }, title: 'प्रोक्टिरा' } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /nav\.greet/);
});

test('extra locale key fails', () => {
  const r = run({ en: EN, hi: { ...EN, extra: 'x' } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /extra/);
});

test('dropped ICU placeholder fails', () => {
  const r = run({ en: EN, hi: { nav: { home: 'घर', greet: 'नमस्ते' }, title: 'प्रोक्टिरा' } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /name/);
});

test('missing reference en.json fails closed', () => {
  const r = run({ hi: EN });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Reference locale en\.json is missing/);
});
// PRC-M434: ICU parse, every app's catalogs, baseline ratchet.
const PLURAL_EN = { count: '{count, plural, =0 {No plans yet.} one {# plan.} other {# plans.}}' };
test('words inside plural options are text, not placeholders', () => {
  const r = run({
    en: PLURAL_EN,
    ar: { count: '{count, plural, =0 {لا توجد خطط} one {خطة} two {خطتان} other {# خطط}}' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
test('invalid ICU message fails (unbalanced brace, missing other)', () => {
  const unbalanced = run({ en: { a: 'Hello {name' } });
  assert.equal(unbalanced.status, 1);
  assert.match(unbalanced.stdout, /syntaxErrors[\s\S]*unterminated|expected/);
  const noOther = run({ en: PLURAL_EN, hi: { count: '{count, plural, one {# योजना}}' } });
  assert.equal(noOther.status, 1);
  assert.match(noOther.stdout, /no \\?"other\\?" option/);
  const badCategory = run({ en: PLURAL_EN, hi: { count: '{count, plural, lots {x} other {y}}' } });
  assert.equal(badCategory.status, 1);
  assert.match(badCategory.stdout, /unknown plural category/);
});
test('an argument renamed inside a plural option is a mismatch', () => {
  const r = run({
    en: { a: '{count, plural, one {{name} has # item} other {{name} has # items}}' },
    hi: { a: '{count, plural, one {{nam} के # आइटम} other {{nam} के # आइटम}}' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /"missing": \[\s*"name"/);
});
function runRepo(apps, baseline) {
  const root = mkdtempSync(join(tmpdir(), 'm434-i18n-'));
  try {
    for (const [app, catalogs] of Object.entries(apps)) {
      const dir = join(root, app, 'src', 'messages');
      mkdirSync(dir, { recursive: true });
      for (const [locale, body] of Object.entries(catalogs)) {
        writeFileSync(join(dir, `${locale}.json`), JSON.stringify(body));
      }
    }
    const baselinePath = join(root, 'baseline.json');
    if (baseline) writeFileSync(baselinePath, JSON.stringify({ catalogs: baseline }));
    return spawnSync(
      process.execPath,
      [script, `--root=${root}`, `--baseline=${baselinePath}`, '--json'],
      { encoding: 'utf8' },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
test('default run covers every app and package catalog directory, not only apps/web', () => {
  const r = runRepo({
    'apps/web': { en: EN, hi: EN },
    'apps/developer-portal': { en: EN, ar: { title: 'x' } },
    'packages/shared/i18n': { en: EN, ta: { ...EN, extra: 'x' } },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    out.catalogs.map((c) => c.messagesDir),
    [
      'apps/developer-portal/src/messages',
      'apps/web/src/messages',
      'packages/shared/i18n/src/messages',
    ],
  );
  assert.equal(out.catalogs[0].locales.ar.ok, false);
  assert.equal(out.catalogs[1].locales.hi.ok, true);
  assert.deepEqual(out.catalogs[2].locales.ta.extra, ['extra']);
});
test('baselined missing keys pass; new missing keys and stale entries fail', () => {
  const dir = 'apps/web/src/messages';
  const hi = { nav: { home: 'घर' }, title: 'प्रोक्टिरा' };
  const pass = runRepo(
    { 'apps/web': { en: EN, hi } },
    { [dir]: { hi: { missing: ['nav.greet'] } } },
  );
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  const grown = runRepo(
    { 'apps/web': { en: EN, hi: { nav: {}, title: 'x' } } },
    {
      [dir]: { hi: { missing: ['nav.greet'] } },
    },
  );
  assert.equal(grown.status, 1);
  assert.match(grown.stdout, /"missing": \[\s*"nav\.home"/);
  const stale = runRepo(
    { 'apps/web': { en: EN, hi: EN } },
    {
      [dir]: { hi: { missing: ['nav.greet'] } },
    },
  );
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /"staleBaseline": \[\s*"nav\.greet"/);
});
test('the repository catalogs pass the gate with the committed baseline', () => {
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /check-i18n: PASS \(\d+ catalog dirs\)/);
});
