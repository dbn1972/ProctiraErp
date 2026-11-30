#!/usr/bin/env node
/**
 * Prod-readiness c12 — every command an operator is told to run must exist.
 *
 * Scans docs/runbooks/*.md, docs/runbooks/alerts/*.md (when present) and
 * docs/operations/*.md and fails when:
 *   - `bash tools/...`, `./tools/...`, `sh tools/...` or `node tools/...` names a
 *     path that does not exist;
 *   - `pnpm <script>` / `pnpm run <script>` names a script missing from the
 *     root package.json;
 *   - `pnpm --filter <package> run <script>` names a workspace package or a
 *     script that does not exist;
 *   - a `.github/workflows/<file>` path, `gh workflow run <file>` or
 *     `--workflow <file>` names a workflow that does not exist.
 * Markdown links are not checked (cross-PR links may land in either order).
 * Placeholders (`<...>`, `{{...}}`, `$VAR`) are skipped.
 *
 * Usage: node tools/scripts/check-runbook-commands.mjs [--root <dir>]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DOC_DIRS = ['docs/runbooks', 'docs/runbooks/alerts', 'docs/operations'];
/** pnpm subcommands that are not package scripts. */
const PNPM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'remove',
  'exec',
  'dlx',
  'why',
  'list',
  'ls',
  'outdated',
  'approve-builds',
  'store',
  'config',
  'audit',
  'update',
]);

const isPlaceholder = (s) => /[<>{}$*]/.test(s);
const clean = (s) => s.replace(/[`'"),;:.]+$/g, '');

/**
 * `pnpm [flags] [--filter <pkg>] [run] <script>` → the script reference, or null
 * for built-in subcommands (install, exec, …).
 * @param {string[]} tokens words after `pnpm`
 */
export function parsePnpm(tokens) {
  let pkg;
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const t = tokens[i];
    if (t === '--filter' || t === '-F') {
      pkg = tokens[i + 1];
      i += 2;
    } else if (t.startsWith('--filter=')) {
      pkg = t.slice('--filter='.length);
      i += 1;
    } else {
      i += 1;
    }
  }
  let script = tokens[i];
  if (script === 'run') script = tokens[i + 1];
  if (!script || PNPM_BUILTINS.has(script) || script.startsWith('-')) return null;
  return pkg ? { kind: 'pnpm-filter', pkg, value: script } : { kind: 'pnpm', value: script };
}

/**
 * Commands referenced in one markdown text.
 * @param {string} text
 * @returns {{ kind: 'path'|'pnpm'|'pnpm-filter'|'workflow', value: string, pkg?: string, line: number }[]}
 */
export function extractReferences(text) {
  const refs = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    for (const m of raw.matchAll(
      /(?:^|[\s`(=|;&])(?:bash|sh|node)\s+(?:\.\/)?(tools\/[^\s`'")|;&]+)/g,
    )) {
      refs.push({ kind: 'path', value: clean(m[1]), line });
    }
    for (const m of raw.matchAll(/(?:^|[\s`(])\.\/(tools\/[^\s`'")|;&]+)/g)) {
      refs.push({ kind: 'path', value: clean(m[1]), line });
    }
    for (const m of raw.matchAll(/(\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml)/g)) {
      refs.push({ kind: 'workflow', value: m[1], line });
    }
    for (const m of raw.matchAll(/gh\s+workflow\s+run\s+([A-Za-z0-9._-]+\.ya?ml)/g)) {
      refs.push({ kind: 'workflow', value: `.github/workflows/${m[1]}`, line });
    }
    for (const m of raw.matchAll(/--workflow[ =]([A-Za-z0-9._-]+\.ya?ml)/g)) {
      refs.push({ kind: 'workflow', value: `.github/workflows/${m[1]}`, line });
    }
    for (const m of raw.matchAll(/(?:^|[\s`(])pnpm\s+([^`|;&\n]+)/g)) {
      const ref = parsePnpm(m[1].trim().split(/\s+/).map(clean));
      if (ref) refs.push({ ...ref, line });
    }
  });
  return refs.filter((r) => !isPlaceholder(r.value) && !(r.pkg && isPlaceholder(r.pkg)));
}

/** Workspace packages by name → scripts. */
export function workspacePackages(root) {
  const out = new Map();
  const ws = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  const globs = [...ws.matchAll(/-\s*['"]?([^'"\n]+?)\/\*['"]?\s*$/gm)].map((m) => m[1]);
  for (const g of globs) {
    const dir = join(root, g);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const pj = join(dir, name, 'package.json');
      if (!existsSync(pj)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pj, 'utf8'));
        if (pkg.name) out.set(pkg.name, pkg.scripts ?? {});
      } catch {
        /* ignore unreadable package.json */
      }
    }
  }
  return out;
}

/**
 * @param {string} root
 * @returns {{ errors: string[], checked: number, files: string[] }}
 */
export function checkRunbookCommands(root = DEFAULT_ROOT) {
  const rootScripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {};
  let packages = null;
  const errors = [];
  const files = [];
  let checked = 0;
  for (const d of DOC_DIRS) {
    const dir = join(root, d);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.md')) continue;
      const file = join(dir, name);
      const rel = relative(root, file);
      files.push(rel);
      for (const ref of extractReferences(readFileSync(file, 'utf8'))) {
        checked += 1;
        const where = `${rel}:${ref.line}`;
        if (ref.kind === 'path' || ref.kind === 'workflow') {
          if (!existsSync(join(root, ref.value)))
            errors.push(`${where}: ${ref.value} does not exist`);
        } else if (ref.kind === 'pnpm') {
          if (!(ref.value in rootScripts)) {
            errors.push(`${where}: pnpm script "${ref.value}" is not in the root package.json`);
          }
        } else {
          packages ??= workspacePackages(root);
          const scripts = packages.get(ref.pkg);
          if (!scripts) errors.push(`${where}: workspace package ${ref.pkg} does not exist`);
          else if (!(ref.value in scripts)) {
            errors.push(`${where}: ${ref.pkg} has no script "${ref.value}"`);
          }
        }
      }
    }
  }
  return { errors, checked, files };
}

const isDirect =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 ? resolve(process.argv[i + 1]) : DEFAULT_ROOT;
  const { errors, checked, files } = checkRunbookCommands(root);
  if (errors.length > 0) {
    console.error(`check-runbook-commands: FAIL (${errors.length} of ${checked} references)`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`check-runbook-commands: PASS (${checked} references in ${files.length} documents)`);
}
