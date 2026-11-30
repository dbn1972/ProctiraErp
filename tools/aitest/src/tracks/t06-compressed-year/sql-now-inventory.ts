/**
 * Static inventory of database-clock uses that the t06 clock cannot move.
 *
 * The compressed year shifts only the gateway's JavaScript clock; Postgres
 * keeps real time. Every `now()`, `CURRENT_DATE`, `CURRENT_TIMESTAMP`,
 * `LOCALTIMESTAMP` or `clock_timestamp()` in db/sql/*.sql and in
 * packages/backend/<pkg>/src/pg-*.ts is therefore a coverage limit of the
 * simulation. Each use is classified:
 *   default  a column DEFAULT (timestamps such as created_at; a date default
 *            such as valid_from DEFAULT CURRENT_DATE is flagged `decides`)
 *   query    a runtime query or function body (flagged `decides` when the
 *            surrounding text names a due/expiry/status/period rule)
 * The suite writes the inventory to its output folder (sql-now-inventory.json)
 * and counts it in the coverage; it is not committed, because any new
 * migration would change it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface NowUse {
  file: string;
  line: number;
  fn: string;
  kind: 'default' | 'query';
  /** The use can change money, a status or a date rule (review candidate). */
  decides: boolean;
  text: string;
}

const NOW_RE = /\b(now\(\)|current_date|current_timestamp|localtimestamp|clock_timestamp\(\))/gi;
const DEFAULT_RE =
  /\bdefault\s+(now\(\)|current_date|current_timestamp|localtimestamp|clock_timestamp\(\))/i;
const DECIDES_RE =
  /\b(due|overdue|expir|valid_(from|to)|status|deadline|effective|retention|purge|until|lock|period|term|window|before|after|age)\w*/i;

function stripLineComment(line: string, sql: boolean): string {
  const i = sql ? line.indexOf('--') : line.indexOf('//');
  return i >= 0 ? line.slice(0, i) : line;
}

export function scanText(file: string, text: string, sql: boolean): NowUse[] {
  const out: NowUse[] = [];
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    const line = stripLineComment(raw, sql);
    if (/^\s*\*/.test(line) || /^\s*\/\*/.test(line)) return;
    const hits = line.match(NOW_RE);
    if (!hits) return;
    const isDefault = DEFAULT_RE.test(line);
    const context = [lines[i - 1] ?? '', line, lines[i + 1] ?? ''].join(' ');
    for (const fn of hits) {
      const f = fn.toLowerCase();
      const decides = isDefault
        ? f === 'current_date' && !/\b(created|updated|recorded)_/i.test(line)
        : DECIDES_RE.test(context);
      out.push({
        file,
        line: i + 1,
        fn: f,
        kind: isDefault ? 'default' : 'query',
        decides,
        text: line.trim().slice(0, 200),
      });
    }
  });
  return out;
}

function sqlFiles(repoRoot: string): string[] {
  const dir = join(repoRoot, 'db/sql');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => join(dir, f));
}

function pgRepoFiles(repoRoot: string): string[] {
  const base = join(repoRoot, 'packages/backend');
  const out: string[] = [];
  for (const pkg of readdirSync(base).sort()) {
    const src = join(base, pkg, 'src');
    let names: string[] = [];
    try {
      names = readdirSync(src, { recursive: true }) as string[];
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      const leaf = n.split('/').at(-1) ?? n;
      if (/^pg-.*\.ts$/.test(leaf) && !/\.test\.ts$/.test(leaf)) out.push(join(src, n));
    }
  }
  return out;
}

export interface NowInventory {
  files: number;
  uses: NowUse[];
  summary: { default: number; query: number; decides: number; byModule: Record<string, number> };
}

export function moduleOf(file: string): string {
  const m = /^packages\/backend\/([^/]+)\//.exec(file);
  return m ? m[1]! : 'db/sql';
}

export function buildNowInventory(repoRoot: string): NowInventory {
  const files = [...sqlFiles(repoRoot), ...pgRepoFiles(repoRoot)];
  const uses: NowUse[] = [];
  for (const abs of files) {
    const rel = relative(repoRoot, abs);
    uses.push(...scanText(rel, readFileSync(abs, 'utf8'), rel.endsWith('.sql')));
  }
  const byModule: Record<string, number> = {};
  for (const u of uses) byModule[moduleOf(u.file)] = (byModule[moduleOf(u.file)] ?? 0) + 1;
  return {
    files: files.length,
    uses,
    summary: {
      default: uses.filter((u) => u.kind === 'default').length,
      query: uses.filter((u) => u.kind === 'query').length,
      decides: uses.filter((u) => u.decides).length,
      byModule,
    },
  };
}
