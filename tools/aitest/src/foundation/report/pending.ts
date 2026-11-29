/**
 * Per-track pending-fixes list (program plan D9). A generated case whose
 * correct-behaviour assertion currently fails is listed here with its finding
 * id; it still runs and is reported `pending-fix` instead of failing the
 * suite. This is not the CI skip allowlist.
 *
 * File: src/tracks/<unit>/pending-fixes.json
 *   { "$comment": "...", "cases": { "<case id>": "AIT-T01-001" } }
 *
 * An entry may instead carry a matcher, for tracks whose case covers more than
 * one defect (t03 invariants): the track records only violations whose detail
 * matches `match` under that case, and every other violation under a case that
 * is not pending, so it still fails.
 *   { "cases": { "<case id>": { "finding": "AIT-T03-001", "match": "<regex>" } } }
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PendingMatcher {
  finding: string;
  match: RegExp;
}

const FINDING_RE = /^AIT-T\d{2}-\d{3}$/;

function readEntries(trackDir: string): Array<[string, string, RegExp | undefined]> {
  const file = join(trackDir, 'pending-fixes.json');
  if (!existsSync(file)) return [];
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { cases?: Record<string, unknown> };
  const out: Array<[string, string, RegExp | undefined]> = [];
  for (const [caseId, value] of Object.entries(doc.cases ?? {})) {
    const entry: { finding?: unknown; match?: unknown } =
      typeof value === 'string'
        ? { finding: value }
        : value !== null && typeof value === 'object'
          ? value
          : {};
    const { finding, match } = entry;
    if (typeof finding !== 'string' || !FINDING_RE.test(finding)) {
      throw new Error(`${file}: case ${caseId} must map to a finding id like AIT-T01-001`);
    }
    if (match === undefined) {
      out.push([caseId, finding, undefined]);
      continue;
    }
    if (typeof match !== 'string' || match.length === 0) {
      throw new Error(`${file}: case ${caseId} match must be a non-empty regex string`);
    }
    out.push([caseId, finding, new RegExp(match)]);
  }
  return out;
}

/** Case id -> finding id, for every entry (plain or with a matcher). */
export function loadPendingFixes(trackDir: string): ReadonlyMap<string, string> {
  return new Map(readEntries(trackDir).map(([caseId, finding]) => [caseId, finding]));
}

/** Case id -> { finding, match } for the entries that carry a matcher. */
export function loadPendingMatchers(trackDir: string): ReadonlyMap<string, PendingMatcher> {
  const out = new Map<string, PendingMatcher>();
  for (const [caseId, finding, match] of readEntries(trackDir)) {
    if (match) out.set(caseId, { finding, match });
  }
  return out;
}
