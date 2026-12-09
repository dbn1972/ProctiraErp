/**
 * Ranks undetected mutants (Survived / NoCoverage) by how much they matter:
 * logic mutators (comparisons, conditions, arithmetic, boolean flips) on lines
 * that decide access, tenant scope, money, payroll, grades or personal-data
 * handling rank highest; changed message text ranks lowest. Writes
 * survivors.csv for the track folder.
 */
import { writeFileSync } from 'node:fs';

import type { Undetected } from './mutation-report.js';
import type { Area } from './targets.js';

export type Tier = 'high' | 'medium' | 'low';

export interface RankedSurvivor extends Undetected {
  target: string;
  area: Area;
  points: number;
  tier: Tier;
  why: string;
}

const LOGIC_MUTATORS: Record<string, string> = {
  EqualityOperator: 'comparison operator changed',
  ConditionalExpression: 'condition forced to a constant',
  LogicalOperator: 'logical operator swapped',
  BooleanLiteral: 'boolean flipped',
  ArithmeticOperator: 'arithmetic operator changed',
  UnaryOperator: 'unary operator changed',
  UpdateOperator: 'increment/decrement changed',
  AssignmentOperator: 'compound assignment changed',
  OptionalChaining: 'optional chaining removed',
  MethodExpression: 'method call swapped',
  Regex: 'regular expression changed',
};

const STRUCTURE_MUTATORS: Record<string, string> = {
  BlockStatement: 'block body removed',
  ArrowFunction: 'function body replaced',
  ObjectLiteral: 'object literal emptied',
  ArrayDeclaration: 'array literal emptied',
};

const DOMAIN: Record<Area, { re: RegExp; what: string }> = {
  'auth-rbac': {
    re: /role|permission|allow|deny|grant|scope|action|resource|admin|token|\balg\b|\biss\b|\baud\b|\bexp\b|\bnbf\b|\bkid\b|signature|lock|attempt|throttle|issuer|audience|area/i,
    what: 'authorization or token decision',
  },
  tenancy: {
    re: /tenant|guc|set_config|\brls\b|scope|host|slug|subdomain|header|institution/i,
    what: 'tenant scoping',
  },
  fees: {
    re: /cents|amount|paid|refund|balance|due|total|discount|scholarship|instal|concession|ledger|waive|penalt|late|round|status|signature|hmac|outstanding|net|major|minor/i,
    what: 'money arithmetic or limit',
  },
  payroll: {
    re: /gross|net|deduct|lop|cents|days|prorat|month|divisor|balance|offboard|half|absent|present|payable|leave/i,
    what: 'payroll arithmetic',
  },
  grading: {
    re: /grade|score|mark|threshold|gpa|round|weight|credit|publish|lock|status|\bmin|\bmax|pass|band|percent/i,
    what: 'grade calculation or grade workflow',
  },
  privacy: {
    re: /hold|erase|eras|anonymi|consent|mask|retention|subject|redact|purpose|dual|approv|status|pii|health|guardian|student|sensitive/i,
    what: 'personal-data handling',
  },
};

const MESSAGE_RE =
  /throw |Error\(|message|log(ger)?\.|console\.|reason:|description|detail|`[^`]*\$\{/;
const BOUNDARY_RE = /^(<|<=|>|>=)$/;

export function rankSurvivor(u: Undetected, target: string, area: Area): RankedSurvivor {
  const context = `${u.sourceLine} ${u.original}`;
  const domain = DOMAIN[area];
  const inDomain = domain.re.test(context);
  const why: string[] = [];
  let points = 0;
  const logic = LOGIC_MUTATORS[u.mutator];
  const structure = STRUCTURE_MUTATORS[u.mutator];
  const messageOnly = u.mutator === 'StringLiteral' && MESSAGE_RE.test(u.sourceLine);
  if (messageOnly) {
    why.push('message or log text only');
  } else if (logic) {
    points += 3;
    why.push(logic);
  } else if (structure) {
    points += 2;
    why.push(structure);
  } else {
    points += 1;
    why.push(`${u.mutator} change`);
  }
  if (!messageOnly && inDomain) {
    points += 2;
    why.push(`on a line that decides ${domain.what}`);
  }
  if (!messageOnly && u.mutator === 'EqualityOperator' && BOUNDARY_RE.test(u.original.trim())) {
    points += 1;
    why.push('limit boundary');
  }
  if (u.status === 'NoCoverage') {
    if (!messageOnly) points += 1;
    why.unshift('no unit test reaches this code');
  } else {
    why.unshift('tests pass with the mutant');
  }
  const tier: Tier = points >= 5 ? 'high' : points >= 3 ? 'medium' : 'low';
  return { ...u, target, area, points, tier, why: why.join('; ') };
}

export function rankAll(
  groups: Array<{ target: string; area: Area; undetected: Undetected[] }>,
): RankedSurvivor[] {
  const out = groups.flatMap((g) => g.undetected.map((u) => rankSurvivor(u, g.target, g.area)));
  return out.sort(
    (a, b) =>
      b.points - a.points ||
      a.target.localeCompare(b.target) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column,
  );
}

export const SURVIVORS_HEADER =
  'rank,tier,target,area,file,line,status,mutator,original,replacement,why_it_matters';

export function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const clip = (s: string, n = 120) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function survivorsCsv(rows: RankedSurvivor[]): string {
  const lines = [SURVIVORS_HEADER];
  rows.forEach((r, i) => {
    lines.push(
      [
        i + 1,
        r.tier,
        r.target,
        r.area,
        r.file,
        r.line,
        r.status,
        r.mutator,
        clip(r.original),
        clip(r.replacement),
        r.why,
      ]
        .map(csvCell)
        .join(','),
    );
  });
  return `${lines.join('\n')}\n`;
}

export function writeSurvivorsCsv(file: string, rows: RankedSurvivor[]): void {
  writeFileSync(file, survivorsCsv(rows));
}
