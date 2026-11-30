/**
 * Loads the committed persona scripts in run order. Order matters: later
 * personas use what earlier ones created (the principal publishes the grade the
 * teacher submitted and approves the registrar's leave request; the parent sees
 * the invoice the bursar issued).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PERSONAS_DIR, type ManualIndex } from './extract-manual.js';
import { validatePersona, type PersonaScript } from './persona-schema.js';

export const PERSONA_ORDER = [
  'teacher',
  'registrar',
  'bursar',
  'principal',
  'nurse',
  'librarian',
  'warden',
  'parent',
  'student',
  'platform-operator',
] as const;

export function loadPersonas(
  index: ManualIndex,
  o: { only?: readonly string[]; dir?: string } = {},
): PersonaScript[] {
  const dir = o.dir ?? PERSONAS_DIR;
  const names = PERSONA_ORDER.filter((n) => !o.only?.length || o.only.includes(n));
  return names.map((name) => {
    const file = join(dir, `${name}.json`);
    const p = JSON.parse(readFileSync(file, 'utf8')) as PersonaScript;
    const errs = validatePersona(p, index);
    if (errs.length > 0) throw new Error(`${file}:\n  ${errs.join('\n  ')}`);
    return p;
  });
}
