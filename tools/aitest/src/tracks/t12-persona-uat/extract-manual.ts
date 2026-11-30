/**
 * Manual index for persona scripts (t12 plan item 1).
 *
 * The user manual lives outside the repo, so the persona scripts are written
 * against a committed index derived from it: every chapter, every `##` / `###`
 * heading, the screen address of a screen section, the numbered steps of a
 * task and its **Result:** line. The index records the manual path and
 * sha256, so a manual revision is visible as a hash change and the scripts'
 * `manualRef` / `manualText` are checked against the revision they were
 * written from.
 *
 *   pnpm --filter @proctira/aitest exec tsx src/tracks/t12-persona-uat/extract-manual.ts \
 *     --manual <path to manual.md> [--write] [--list '<chapter number>']
 *
 * `--write` rewrites manual-index.json next to this file; `--list 7` prints the
 * headings and steps of chapter 7 so a script author works from the real text.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ManualStep {
  n: number;
  text: string;
}

export interface ManualHeading {
  level: 2 | 3;
  title: string;
  line: number;
  /** `<!-- screen: /path -->` of a screen section. */
  screen?: string;
  steps?: ManualStep[];
  result?: string;
  /** "Known limitation" sentences of the section (bold removed). */
  limitations?: string[];
  /**
   * Plain text lines of the section (images and captions left out). Kept in
   * the committed index only for sections a persona script references.
   */
  body?: string[];
}

export interface ManualChapter {
  /** e.g. `7. Attendance` or `Appendix B: Role matrix`. */
  title: string;
  line: number;
  headings: ManualHeading[];
}

export interface ManualIndex {
  manual: { path: string; sha256: string; lines: number };
  chapters: ManualChapter[];
}

/** Bold markers and surrounding space removed, so script text compares on words. */
export function plainText(s: string): string {
  return s.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
}

export function parseManual(text: string, path: string): ManualIndex {
  const lines = text.split('\n');
  const chapters: ManualChapter[] = [];
  let chapter: ManualChapter | undefined;
  let heading: ManualHeading | undefined;
  let inLimitations: ManualHeading | undefined;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const line = i + 1;
    const h1 = /^# (.+)$/.exec(raw);
    if (h1) {
      chapter = { title: plainText(h1[1] ?? ''), line, headings: [] };
      chapters.push(chapter);
      heading = undefined;
      continue;
    }
    const h = /^(##|###) (.+)$/.exec(raw);
    if (h && chapter) {
      heading = {
        level: h[1] === '##' ? 2 : 3,
        title: plainText(h[2] ?? ''),
        line,
      };
      chapter.headings.push(heading);
      continue;
    }
    if (!heading) continue;
    if (raw.trim() && !/^!\[|^\*Figure|^<!--|^\|[-| ]+\|$/.test(raw)) {
      (heading.body ??= []).push(plainText(raw));
    }
    const screen = /^<!-- screen: (.+?) -->$/.exec(raw);
    if (screen && !heading.screen) {
      heading.screen = (screen[1] ?? '').trim();
      continue;
    }
    const step = /^(\d+)\. (.+)$/.exec(raw);
    if (step && heading.level === 3) {
      (heading.steps ??= []).push({ n: Number(step[1]), text: plainText(step[2] ?? '') });
      continue;
    }
    const result = /^\*\*Result:\*\* (.+)$/.exec(raw);
    if (result && heading.level === 3 && heading.result === undefined) {
      heading.result = plainText(result[1] ?? '');
      continue;
    }
    if (raw === '**Known limitations**') {
      inLimitations = heading;
      continue;
    }
    const sub = /^\s+- (.+)$/.exec(raw);
    if (sub && inLimitations === heading && heading.limitations?.length) {
      const last = heading.limitations.length - 1;
      heading.limitations[last] = `${heading.limitations[last] ?? ''} ${plainText(sub[1] ?? '')}`;
      continue;
    }
    const lim = /^(?:- )?\*\*Known limitation:\*\* (.+)$/.exec(raw);
    if (lim || (inLimitations === heading && /^- (.+)$/.test(raw))) {
      const t = plainText((lim?.[1] ?? raw.replace(/^- /, '')).replace(/^Known limitation: /, ''));
      if (t && t !== 'None known.') (heading.limitations ??= []).push(t);
    }
  }
  return {
    manual: {
      path,
      sha256: createHash('sha256').update(text).digest('hex'),
      lines: lines.length,
    },
    chapters,
  };
}

/** `<chapter title> § <heading title>`, the form persona scripts use. */
export function refOf(chapter: ManualChapter, heading: ManualHeading): string {
  return `${chapter.title} § ${heading.title}`;
}

export function findRef(
  index: ManualIndex,
  ref: string,
): { chapter: ManualChapter; heading: ManualHeading } | undefined {
  const [chapterTitle, headingTitle] = ref.split(' § ');
  const chapter = index.chapters.find((c) => c.title === chapterTitle);
  const heading = chapter?.headings.find((h) => h.title === headingTitle);
  return chapter && heading ? { chapter, heading } : undefined;
}

export function chapterNumber(c: ManualChapter): string {
  return /^(\d+)\./.exec(c.title)?.[1] ?? c.title;
}

export function listChapter(index: ManualIndex, number: string): string {
  const out: string[] = [];
  for (const c of index.chapters.filter((x) => chapterNumber(x) === number)) {
    out.push(`# ${c.title} (line ${c.line})`);
    for (const h of c.headings) {
      out.push(
        `${h.level === 2 ? '##' : '###'} ${h.title}${h.screen ? `  [${h.screen}]` : ''}  (line ${h.line})`,
      );
      for (const s of h.steps ?? []) out.push(`    ${s.n}. ${s.text}`);
      if (h.result) out.push(`    Result: ${h.result}`);
      for (const l of h.limitations ?? []) out.push(`    Limitation: ${l}`);
    }
  }
  return out.join('\n');
}

/** Drops `body` from every section that is not in `keep` (refs used by the scripts). */
export function pruneBodies(index: ManualIndex, keep: ReadonlySet<string>): ManualIndex {
  return {
    ...index,
    chapters: index.chapters.map((c) => ({
      ...c,
      headings: c.headings.map((h) => {
        if (keep.has(refOf(c, h))) return h;
        const { body: _body, ...rest } = h;
        return rest;
      }),
    })),
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const MANUAL_INDEX_FILE = join(HERE, 'manual-index.json');
export const PERSONAS_DIR = join(HERE, 'personas');

/** Every manualRef (task and limitation) the committed persona scripts use. */
export function referencedRefs(dir = PERSONAS_DIR): Set<string> {
  const refs = new Set<string>();
  if (!existsSync(dir)) return refs;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const p = JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
      tasks?: Array<{ manualRef?: string; steps?: Array<{ limitation?: { manualRef?: string } }> }>;
    };
    for (const t of p.tasks ?? []) {
      if (t.manualRef) refs.add(t.manualRef);
      for (const s of t.steps ?? []) if (s.limitation?.manualRef) refs.add(s.limitation.manualRef);
    }
  }
  return refs;
}

export function loadManualIndex(file = MANUAL_INDEX_FILE): ManualIndex {
  return JSON.parse(readFileSync(file, 'utf8')) as ManualIndex;
}

function main(argv: string[]): void {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const manual = arg('--manual');
  if (!manual) {
    process.stderr.write('usage: extract-manual.ts --manual <manual.md> [--write] [--list N]\n');
    process.exit(2);
  }
  const index = parseManual(readFileSync(manual, 'utf8'), manual);
  const list = arg('--list');
  if (list) process.stdout.write(`${listChapter(index, list)}\n`);
  if (argv.includes('--write')) {
    const pruned = pruneBodies(index, referencedRefs());
    writeFileSync(MANUAL_INDEX_FILE, `${JSON.stringify(pruned, null, 1)}\n`);
    const headings = index.chapters.reduce((n, c) => n + c.headings.length, 0);
    process.stdout.write(
      `wrote ${MANUAL_INDEX_FILE}: ${index.chapters.length} chapters, ${headings} headings, sha256 ${index.manual.sha256}\n`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
