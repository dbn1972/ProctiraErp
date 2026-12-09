/**
 * Derives `screens.json` from the user manual's screen assignment table
 * (`inventory/assignment.csv` of the manual task folder, outside the repo):
 * the 285 screens the manual describes, the role it names for each, its
 * module, chapter and how the manual verified it. Records the source path and
 * sha256 so a later manual revision is visible.
 *
 *   pnpm --filter @proctira/aitest exec tsx src/tracks/t11-accessibility/extract-screens.ts \
 *     --assignment <manual folder>/inventory/assignment.csv --write
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ManualScreen {
  /** Manual key: `/route` (web), `<app>:/route` or `mobile:/route`. */
  screen: string;
  module: string;
  chapter: string;
  /** Role label exactly as the manual names it. */
  role: string;
  verification: string;
  status: string;
}

export interface ScreensDoc {
  source: { path: string; sha256: string };
  screens: ManualScreen[];
}

/** RFC 4180 CSV (quoted cells, doubled quotes, newlines inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== '');
}

/** Modules that are their own app; the manual lists their routes without the app prefix. */
const APP_MODULES = new Set([
  'mobile',
  'registration-portal',
  'admin-console',
  'install-wizard',
  'developer-portal',
  'public-website',
]);

/** `/x` for the web app, `<app>:/x` for the other apps and mobile. */
export function screenKey(module: string, route: string): string {
  return APP_MODULES.has(module) && route.startsWith('/') ? `${module}:${route}` : route;
}

export function screensFromAssignment(csv: string): ManualScreen[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) throw new Error('assignment.csv is empty');
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`assignment.csv has no column ${name}`);
    return i;
  };
  const c = {
    screen: col('screen'),
    module: col('module'),
    chapter: col('chapter'),
    role: col('role'),
    verification: col('expected_verification'),
    status: col('status'),
  };
  return rows.map((r) => ({
    screen: screenKey(r[c.module] ?? '', r[c.screen] ?? ''),
    module: r[c.module] ?? '',
    chapter: r[c.chapter] ?? '',
    role: r[c.role] ?? '',
    verification: r[c.verification] ?? '',
    status: r[c.status] ?? '',
  }));
}

export const SCREENS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'screens.json');

export function loadScreensDoc(file = SCREENS_FILE): ScreensDoc {
  return JSON.parse(readFileSync(file, 'utf8')) as ScreensDoc;
}

function main(): void {
  const args = process.argv.slice(2);
  const at = args.indexOf('--assignment');
  const path = at >= 0 ? args[at + 1] : undefined;
  if (!path) throw new Error('usage: extract-screens.ts --assignment <assignment.csv> [--write]');
  const raw = readFileSync(path, 'utf8');
  const doc: ScreensDoc = {
    source: { path, sha256: createHash('sha256').update(raw).digest('hex') },
    screens: screensFromAssignment(raw),
  };
  if (args.includes('--write')) writeFileSync(SCREENS_FILE, `${JSON.stringify(doc, null, 2)}\n`);
  process.stdout.write(
    `${doc.screens.length} screens from ${path} (sha256 ${doc.source.sha256})\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
