import { describe, expect, it } from 'vitest';

import {
  findRef,
  listChapter,
  loadManualIndex,
  parseManual,
  pruneBodies,
  referencedRefs,
} from './extract-manual.js';
import { loadPersonas, PERSONA_ORDER } from './personas.js';
import {
  limitationFound,
  manualTextFound,
  validatePersona,
  type PersonaScript,
} from './persona-schema.js';

const SAMPLE = [
  '# 7. Attendance',
  '',
  '## Common tasks',
  '',
  "### Mark today's attendance for a class",
  '',
  '1. In the sidebar, select **Attendance**.',
  '2. Select **Submit attendance**.',
  '',
  '**Result:** A message such as "Recorded 30 new" appears.',
  '',
  '## Mark attendance',
  '',
  '<!-- screen: /attendance -->',
  '',
  '| **Load roster** | Loads the students |',
  '|---|---|',
  '',
  '**Known limitations**',
  '',
  '- **Known limitation:** The **Academic period** list shows only "No academic periods".',
  '- **Known limitation:** Some entries open **Access denied**:',
  '  - registrars: **Students**;',
  '',
  '# 8. Assessments',
].join('\n');

describe('parseManual', () => {
  const index = parseManual(SAMPLE, '/m.md');

  it('indexes chapters, headings, steps, results, screens and limitations', () => {
    expect(index.manual.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(index.chapters.map((c) => c.title)).toEqual(['7. Attendance', '8. Assessments']);
    const task = findRef(index, "7. Attendance § Mark today's attendance for a class");
    expect(task?.heading.steps).toEqual([
      { n: 1, text: 'In the sidebar, select Attendance.' },
      { n: 2, text: 'Select Submit attendance.' },
    ]);
    expect(task?.heading.result).toBe('A message such as "Recorded 30 new" appears.');
    const screen = findRef(index, '7. Attendance § Mark attendance');
    expect(screen?.heading.screen).toBe('/attendance');
    expect(screen?.heading.limitations).toEqual([
      'The Academic period list shows only "No academic periods".',
      'Some entries open Access denied: registrars: Students;',
    ]);
    expect(listChapter(index, '7')).toContain('1. In the sidebar, select Attendance.');
  });

  it('finds step text, body text and limitations for script validation', () => {
    const ref = "7. Attendance § Mark today's attendance for a class";
    expect(manualTextFound(index, ref, 'Select **Submit attendance**')).toBe(true);
    expect(manualTextFound(index, ref, 'Select Delete attendance')).toBe(false);
    expect(manualTextFound(index, '7. Attendance § Mark attendance', 'Loads the students')).toBe(
      true,
    );
    expect(limitationFound(index, '7. Attendance § Mark attendance', 'registrars: Students')).toBe(
      true,
    );
    expect(limitationFound(index, '7. Attendance § Mark attendance', 'teachers: Library')).toBe(
      false,
    );
  });

  it('keeps section bodies only for referenced sections', () => {
    const pruned = pruneBodies(index, new Set(['7. Attendance § Mark attendance']));
    const [c] = pruned.chapters;
    expect(c?.headings.find((h) => h.title === 'Mark attendance')?.body).toBeDefined();
    expect(c?.headings.find((h) => h.title === 'Common tasks')?.body).toBeUndefined();
  });
});

describe('committed persona scripts', () => {
  const index = loadManualIndex();

  it('all ten personas validate against the committed manual index', () => {
    const personas = loadPersonas(index);
    expect(personas.map((p) => p.persona)).toEqual([...PERSONA_ORDER]);
    for (const p of personas) expect(p.tasks.length).toBeGreaterThanOrEqual(3);
  });

  it('every referenced section keeps its body in the index', () => {
    for (const ref of referencedRefs()) {
      expect(findRef(index, ref), ref).toBeDefined();
    }
  });

  it('rejects scripts that drift from the manual', () => {
    const [p] = loadPersonas(index, { only: ['teacher'] });
    const bad = JSON.parse(JSON.stringify(p)) as PersonaScript;
    const task = bad.tasks[0];
    if (!task?.steps[0]) throw new Error('teacher has no task');
    task.manualRef = '1. Getting started § No such heading';
    task.steps[0].manualText = 'Text the manual never says';
    bad.manual.sha256 = '0'.repeat(64);
    const errs = validatePersona(bad, index);
    expect(errs.some((e) => e.includes('differs from the index'))).toBe(true);
    expect(errs.some((e) => e.includes('manualRef not in the manual'))).toBe(true);
    expect(validatePersona({}, index).length).toBeGreaterThan(0);
  });
});
