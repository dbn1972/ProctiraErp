import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * PRC-L399 (topic 17, owner-approved 2026-10-27: "delete dead routes/layouts"):
 * the `(portal)` route group had a layout and no pages, and its sidebar linked
 * to /dashboard/api-keys, /dashboard/plugins, /dashboard/webhooks and
 * /dashboard/sandbox, none of which exist. Every internal link literal in the
 * portal source must resolve to an App Router page, and no route group may
 * wrap zero pages.
 */
const APP_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(APP_DIR, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** Route path for each `page.tsx`, with `(group)` segments removed. */
function routedPaths(): Set<string> {
  const routes = new Set<string>();
  for (const file of walk(APP_DIR)) {
    if (!/\/page\.tsx$/.test(file)) continue;
    const segments = relative(APP_DIR, dirname(file))
      .split('/')
      .filter((s) => s !== '' && !/^\(.*\)$/.test(s));
    routes.add('/' + segments.join('/'));
  }
  return routes;
}

function internalLinkTargets(): Array<{ file: string; href: string }> {
  const targets: Array<{ file: string; href: string }> = [];
  for (const file of walk(SRC_DIR)) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/href(?:=|:\s*)["'{]\s*'?(\/[^"'`\s}]*)/g)) {
      const href = match[1]!.split('#')[0]!.split('?')[0]!;
      targets.push({ file: relative(SRC_DIR, file), href: href === '' ? '/' : href });
    }
  }
  return targets;
}

describe('developer portal internal links (PRC-L399)', () => {
  it('finds the link literals it is meant to check', () => {
    expect(internalLinkTargets().length).toBeGreaterThan(5);
  });

  it('every internal link target has a page', () => {
    const routes = routedPaths();
    const dead = internalLinkTargets().filter(
      ({ href }) => !routes.has(href.replace(/\/$/, '') || '/'),
    );
    expect(dead).toEqual([]);
  });

  it('has no route group without a page beneath it', () => {
    const emptyGroups = readdirSync(APP_DIR)
      .filter((entry) => /^\(.*\)$/.test(entry))
      .filter((group) => !walk(join(APP_DIR, group)).some((f) => /\/page\.tsx$/.test(f)));
    expect(emptyGroups).toEqual([]);
    expect(existsSync(join(APP_DIR, '(portal)'))).toBe(false);
  });
});
