/**
 * Parser for the user manual's role matrix (Appendix B "Role matrix" of
 * .agents/tasks/ProctiraErp-user-manual-2026-11-26/manual.md): the 13-column
 * "Role and module access" table and the "Other roles" table.
 *
 * Cells: Y opens, R opens read-only, – Access denied, →P / →S sent to the
 * parent / student portal; "(note N)" annotations are kept.
 */
import { createHash } from 'node:crypto';

export type ManualCell = 'Y' | 'R' | '-' | 'P' | 'S';

export interface ManualMatrix {
  source: { path: string; sha256: string; heading: string; line: number };
  columns: Array<{ label: string; roleId: string }>;
  modules: string[];
  /** cells[module][roleId] */
  cells: Record<string, Record<string, { value: ManualCell; notes: number[] }>>;
  notes: Record<string, string>;
  /** "Other roles" table: listed modules open (Y); every other module is implied denied. */
  otherRoles: Array<{
    label: string;
    roleIds: string[];
    modules: string[];
    /** Parts of a combined module row the text names (e.g. only the access log). */
    parts: Record<string, string[]>;
    text: string;
  }>;
}

/**
 * Manual column label → gateway role id. The UAT role users (UAT_ROLE_USERS)
 * use these roles; "Platform admin" is uat-platform-admin (super-admin) and
 * "Parent" is uat-parent (guardian).
 */
export const MANUAL_COLUMN_ROLES: Readonly<Record<string, string>> = {
  'Platform admin': 'super-admin',
  'School admin': 'admin',
  Principal: 'principal',
  Teacher: 'teacher',
  'Office staff': 'staff',
  Bursar: 'bursar',
  Registrar: 'registrar',
  'Hostel warden': 'warden',
  'Transport officer': 'transport_officer',
  Nurse: 'nurse',
  Librarian: 'librarian',
  Parent: 'guardian',
  Student: 'student',
};

/** "Other roles" labels → role ids (catalogue spelling). */
export const OTHER_ROLE_LABELS: Readonly<Record<string, string[]>> = {
  'Health administrator': ['health_admin'],
  'Health officer': ['health_officer'],
  'School nurse, counsellor': ['school_nurse', 'counsellor'],
  'Communications officer': ['communications_officer'],
  'Examinations officer': ['examinations_officer'],
  'HR officer, staff administrator, admissions officer': [
    'hr_officer',
    'staff_admin',
    'admissions_officer',
  ],
  'Finance officer, accountant': ['finance_officer', 'accountant'],
  'Hostel manager, hostel administrator, hostel clerk': [
    'hostel_manager',
    'hostel_admin',
    'hostel_clerk',
  ],
  'Transport manager, fleet manager, transport administrator': [
    'transport_manager',
    'fleet_manager',
    'transport_admin',
  ],
};

/** Phrases of the "Other roles" text → module row of the main table. */
const OTHER_ROLE_MODULE_PHRASES: ReadonlyArray<[RegExp, string, string?]> = [
  [/health records/i, 'Health records'],
  [/health registers/i, 'Health registers and health-data access log', 'registers'],
  [/health-data access log/i, 'Health registers and health-data access log', 'access-log'],
  [/\*\*Communication\*\*/, 'Communication'],
  [/\*\*Examinations\*\*/, 'Examinations'],
  [/\*\*Staff\*\*/, 'Staff, HR and payroll'],
  [/\*\*Fees\*\*/, 'Fees'],
  [/\*\*Hostel\*\*/, 'Hostel'],
  [/\*\*Transport\*\*/, 'Transport'],
];

const splitRow = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

export function parseCell(raw: string): { value: ManualCell; notes: number[] } {
  const notes = [...raw.matchAll(/note (\d+)/g)].map((m) => Number(m[1]));
  const v = raw.replace(/\(note \d+\)/g, '').trim();
  if (v === 'Y') return { value: 'Y', notes };
  if (v === 'R') return { value: 'R', notes };
  if (v === '–' || v === '-' || v === '—') return { value: '-', notes };
  if (v === '→P') return { value: 'P', notes };
  if (v === '→S') return { value: 'S', notes };
  throw new Error(`unknown manual cell "${raw}"`);
}

export function parseManualMatrix(text: string, path = '<memory>'): ManualMatrix {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^# Appendix B: Role matrix/.test(l));
  if (start < 0) throw new Error('Appendix B: Role matrix not found');
  const end = lines.findIndex((l, i) => i > start && /^# /.test(l));
  const body = lines.slice(start, end < 0 ? undefined : end);
  const headerIdx = body.findIndex((l) => l.startsWith('| Module'));
  if (headerIdx < 0) throw new Error('role and module table not found');
  const header = splitRow(body[headerIdx] ?? '');
  const columns = header.slice(1).map((label) => {
    const roleId = MANUAL_COLUMN_ROLES[label];
    if (!roleId) throw new Error(`manual column "${label}" has no role mapping`);
    return { label, roleId };
  });
  const cells: ManualMatrix['cells'] = {};
  const modules: string[] = [];
  let i = headerIdx + 2;
  for (; i < body.length && (body[i] ?? '').startsWith('|'); i++) {
    const row = splitRow(body[i] ?? '');
    const module = (row[0] ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (row.length !== columns.length + 1) {
      throw new Error(`manual row "${module}" has ${row.length - 1} cells, want ${columns.length}`);
    }
    modules.push(module);
    cells[module] = {};
    columns.forEach((c, j) => {
      cells[module]![c.roleId] = parseCell(row[j + 1] ?? '');
    });
  }
  const notes: Record<string, string> = {};
  for (; i < body.length; i++) {
    const m = /^(\d+)\. (.*)$/.exec(body[i] ?? '');
    if (m) notes[m[1] ?? ''] = m[2] ?? '';
    if (/^## Other roles/.test(body[i] ?? '')) break;
  }
  const otherRoles: ManualMatrix['otherRoles'] = [];
  for (; i < body.length; i++) {
    const l = body[i] ?? '';
    if (!l.startsWith('|') || l.startsWith('| Role') || l.startsWith('|---')) continue;
    const [label = '', what = ''] = splitRow(l);
    const roleIds = OTHER_ROLE_LABELS[label];
    if (!roleIds) throw new Error(`manual "Other roles" label "${label}" has no role mapping`);
    const hits = OTHER_ROLE_MODULE_PHRASES.filter(([re]) => re.test(what));
    const parts: Record<string, string[]> = {};
    for (const [, mod, part] of hits) if (part) (parts[mod] ??= []).push(part);
    const modules = [...new Set(hits.map(([, mod]) => mod))];
    otherRoles.push({ label, roleIds, modules, parts, text: what });
  }
  const startLine = start + 1;
  return {
    source: {
      path,
      sha256: createHash('sha256').update(text).digest('hex'),
      heading: 'Appendix B: Role matrix',
      line: startLine,
    },
    columns,
    modules,
    cells,
    notes,
    otherRoles,
  };
}

/** The manual's verdict for (role, module), or undefined when it says nothing. */
export function manualCellFor(
  m: ManualMatrix,
  roleId: string,
  module: string,
  part?: string,
): { value: ManualCell; notes: number[]; implied: boolean } | undefined {
  const c = m.cells[module]?.[roleId];
  if (c) return { ...c, implied: false };
  const other = m.otherRoles.find((o) => o.roleIds.includes(roleId));
  if (!other) return undefined;
  const parts = other.parts[module];
  if (other.modules.includes(module) && (!part || !parts || parts.includes(part))) {
    return { value: 'Y', notes: [], implied: false };
  }
  // The main table opens these to every staff column (portals: note 4).
  if (/^Dashboard|^Notifications/.test(module)) return { value: 'Y', notes: [], implied: true };
  if (/^(Parent|Student) portal$/.test(module)) return { value: 'Y', notes: [4], implied: true };
  return { value: '-', notes: [], implied: true };
}
