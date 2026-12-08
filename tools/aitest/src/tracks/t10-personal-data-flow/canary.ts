/**
 * t10 canaries: unique synthetic strings planted in personal, child, health
 * and staff fields so every sink (API responses, logs, events, exports,
 * backups, audit and analytics tables) can be searched for exact values with
 * no false positives. Values look like `AITCANARY-<run>-<FIELD>`; emails and
 * phones keep a valid shape around the token. Search is case-insensitive
 * because some sinks lower-case or title-case values.
 */

/** Data classes of the field inventory (track plan). */
export type FieldClass = 'personal' | 'child' | 'health' | 'financial' | 'contact' | 'identifier';

/** Whose record a canary belongs to. */
export type CanarySubject =
  | 'student' // rich seeded student, renamed through the API
  | 'guardian' // guardian block of that student's profile
  | 'staff' // seeded staff member, renamed through the API
  | 'erase-student' // fresh student for the erasure lifecycle
  | 'hold-student' // fresh student under a subject legal hold
  | 'erase-staff'; // fresh staff member for the staff erasure lifecycle

export interface CanaryDef {
  /** Stable field key used in case ids, e.g. `student.nationalId`. */
  field: string;
  subject: CanarySubject;
  classes: readonly FieldClass[];
  /** Builds the planted value from the token. */
  shape?: 'plain' | 'email' | 'phone';
}

export interface Canary extends CanaryDef {
  /** Uppercase token searched in every sink. */
  token: string;
  /** Value actually sent to the API. */
  value: string;
}

export const CANARY_PREFIX = 'AITCANARY';

/**
 * Every planted field. Health fields are on the rich student (allergy,
 * condition, diagnosis, counselling) so they meet the same role walk.
 */
export const CANARY_DEFS: readonly CanaryDef[] = [
  { field: 'student.firstName', subject: 'student', classes: ['personal', 'child'] },
  { field: 'student.lastName', subject: 'student', classes: ['personal', 'child'] },
  { field: 'student.nationalId', subject: 'student', classes: ['identifier', 'child'] },
  { field: 'student.identityDocument', subject: 'student', classes: ['identifier', 'child'] },
  { field: 'student.phone', subject: 'student', classes: ['contact', 'child'], shape: 'phone' },
  { field: 'student.address', subject: 'student', classes: ['contact', 'child'] },
  { field: 'guardian.name', subject: 'guardian', classes: ['personal'] },
  { field: 'guardian.phone', subject: 'guardian', classes: ['contact'], shape: 'phone' },
  { field: 'guardian.email', subject: 'guardian', classes: ['contact'], shape: 'email' },
  { field: 'health.allergy', subject: 'student', classes: ['health', 'child'] },
  { field: 'health.condition', subject: 'student', classes: ['health', 'child'] },
  { field: 'health.medication', subject: 'student', classes: ['health', 'child'] },
  { field: 'health.diagnosis', subject: 'student', classes: ['health', 'child'] },
  { field: 'health.counsellingReason', subject: 'student', classes: ['health', 'child'] },
  { field: 'health.counsellingNotes', subject: 'student', classes: ['health', 'child'] },
  { field: 'staff.firstName', subject: 'staff', classes: ['personal'] },
  { field: 'staff.lastName', subject: 'staff', classes: ['personal'] },
  { field: 'staff.identityNumber', subject: 'staff', classes: ['identifier'] },
  { field: 'staff.phone', subject: 'staff', classes: ['contact'], shape: 'phone' },
  { field: 'staff.email', subject: 'staff', classes: ['contact'], shape: 'email' },
  { field: 'erase.firstName', subject: 'erase-student', classes: ['personal', 'child'] },
  { field: 'erase.lastName', subject: 'erase-student', classes: ['personal', 'child'] },
  { field: 'erase.nationalId', subject: 'erase-student', classes: ['identifier', 'child'] },
  { field: 'erase.guardianPhone', subject: 'erase-student', classes: ['contact'], shape: 'phone' },
  { field: 'erase.allergy', subject: 'erase-student', classes: ['health', 'child'] },
  { field: 'hold.firstName', subject: 'hold-student', classes: ['personal', 'child'] },
  { field: 'hold.lastName', subject: 'hold-student', classes: ['personal', 'child'] },
  { field: 'erasestaff.firstName', subject: 'erase-staff', classes: ['personal'] },
  { field: 'erasestaff.lastName', subject: 'erase-staff', classes: ['personal'] },
  { field: 'erasestaff.identityNumber', subject: 'erase-staff', classes: ['identifier'] },
  { field: 'erasestaff.phone', subject: 'erase-staff', classes: ['contact'], shape: 'phone' },
  { field: 'erasestaff.email', subject: 'erase-staff', classes: ['contact'], shape: 'email' },
];

/** Short uppercase run id (letters/digits only) so tokens stay unique per run. */
export function newRunId(rand: () => number = Math.random): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[Math.floor(rand() * alphabet.length)];
  return out;
}

export function canaryToken(run: string, field: string): string {
  const f = field.replace(/[^A-Za-z0-9]+/g, '').toUpperCase();
  return `${CANARY_PREFIX}-${run.toUpperCase()}-${f}`;
}

export function buildCanaries(run: string, defs: readonly CanaryDef[] = CANARY_DEFS): Canary[] {
  return defs.map((d) => {
    const token = canaryToken(run, d.field);
    let value = token;
    if (d.shape === 'email') value = `${token.toLowerCase()}@aitest.invalid`;
    if (d.shape === 'phone') value = `+91 ${token}`;
    return { ...d, token, value };
  });
}

export function canaryByField(canaries: readonly Canary[], field: string): Canary {
  const c = canaries.find((x) => x.field === field);
  if (!c) throw new Error(`unknown canary field ${field}`);
  return c;
}

/** Fields of the canaries whose token occurs in `text` (case-insensitive). */
export function findCanaries(text: string, canaries: readonly Canary[]): string[] {
  if (!text) return [];
  const upper = text.toUpperCase();
  if (!upper.includes(CANARY_PREFIX)) return [];
  // Whole tokens only: a token never matches inside a longer token.
  const byToken = new Map(canaries.map((c) => [c.token, c.field]));
  const hits = new Set<string>();
  for (const m of upper.matchAll(/AITCANARY-[A-Z0-9]+-[A-Z0-9]+/g)) {
    const field = byToken.get(m[0]);
    if (field) hits.add(field);
  }
  return [...hits].sort();
}

/** True when any token of this run occurs in `text`. */
export function containsRun(text: string, run: string): boolean {
  return text.toUpperCase().includes(`${CANARY_PREFIX}-${run.toUpperCase()}-`);
}
