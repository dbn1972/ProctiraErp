import { describe, expect, it } from 'vitest';
import { parseFcFamilies, fontCoverage, missingLocales } from './fonts.js';
import { script, KEYBOARD_PREP, TAB_STEP, REFLOW } from './probes.js';
import {
  axeRuleMeta,
  findingFor,
  groupFailures,
  proposedPendingFixes,
  routeCsv,
  RULES,
  type FailedCase,
} from './report.js';

const fc = (over: Partial<FailedCase>): FailedCase => ({
  caseId: 'a11y:web:/x:axe:color-contrast',
  app: 'web',
  route: '/x',
  check: 'axe',
  rule: 'color-contrast',
  detail: 'serious contrast 3.1',
  meta: axeRuleMeta('color-contrast', 'serious'),
  ...over,
});

describe('severity', () => {
  it('maps axe impact and makes missing names high', () => {
    expect(axeRuleMeta('color-contrast', 'serious').severity).toBe('medium');
    expect(axeRuleMeta('aria-hidden-focus', 'critical').severity).toBe('high');
    expect(axeRuleMeta('region', 'moderate').severity).toBe('low');
    expect(axeRuleMeta('button-name', 'minor').severity).toBe('high');
    expect(RULES['keyboard:no-trap']?.severity).toBe('high');
    expect(RULES['names:control-name']?.severity).toBe('high');
  });
});

describe('groupFailures', () => {
  it('groups by app, check and rule and orders by severity', () => {
    const groups = groupFailures([
      fc({}),
      fc({ caseId: 'a11y:web:/y:axe:color-contrast', route: '/y' }),
      fc({
        caseId: 'a11y:web:/y:keyboard:no-trap',
        route: '/y',
        check: 'keyboard',
        rule: 'no-trap',
        meta: RULES['keyboard:no-trap']!,
      }),
      fc({ caseId: 'a11y:admin-console:/x:axe:color-contrast', app: 'admin-console' }),
    ]);
    expect(groups.map((g) => g.key)).toEqual([
      'web|keyboard|no-trap',
      'admin-console|axe|color-contrast',
      'web|axe|color-contrast',
    ]);
    expect(groups[2]?.cases).toHaveLength(2);
    const f = findingFor(groups[2]!);
    expect(f.title).toContain('2 screens of web');
    expect(f.category).toBe('other');
    expect(f.evidence).toContain('/x /y');
  });

  it('proposes pending fixes keyed by case id', () => {
    const groups = groupFailures([
      fc({}),
      fc({ caseId: 'a11y:web:/y:axe:color-contrast', route: '/y' }),
    ]);
    const p = proposedPendingFixes(groups, ['AIT-T11-001']);
    expect(p.cases).toEqual({
      'a11y:web:/x:axe:color-contrast': 'AIT-T11-001',
      'a11y:web:/y:axe:color-contrast': 'AIT-T11-001',
    });
  });
});

describe('routeCsv', () => {
  it('quotes cells with commas', () => {
    const csv = routeCsv([
      {
        screen: 'web:/x',
        app: 'web',
        route: '/x',
        actor: 'admin',
        url: '/x?a=1,2',
        load: 'ok 200 /x',
        axe: ['color-contrast'],
        keyboard: [],
        names: [],
        zoom: [],
        motion: [],
        tabStops: 3,
        ms: 10,
      },
    ]);
    expect(csv.split('\n')[1]).toBe(
      'web:/x,web,/x,admin,"/x?a=1,2",ok 200 /x,color-contrast,,,,,3,10',
    );
  });
});

describe('fonts', () => {
  it('parses fc-list family output', () => {
    expect(parseFcFamilies('Noto Sans Devanagari\nLohit Devanagari,Lohit Hindi\n\n')).toEqual([
      'Lohit Devanagari',
      'Lohit Hindi',
      'Noto Sans Devanagari',
    ]);
  });

  it('reports locales without a font', () => {
    const cov = fontCoverage((args) => (args[0] === ':lang=ta' ? '' : 'Noto Sans X\n'));
    expect(missingLocales(cov)).toEqual(['ta']);
    expect(
      fontCoverage(() => {
        throw new Error('no fc-list');
      }).hi,
    ).toEqual([]);
  });
});

describe('probes', () => {
  it('are self-contained JavaScript expressions with their argument inlined', () => {
    for (const body of [KEYBOARD_PREP, TAB_STEP, REFLOW]) {
      const src = script(body, { a: 1 });
      expect(src.startsWith('(function (ARG) {')).toBe(true);
      expect(src.endsWith('})({"a":1})')).toBe(true);
      expect(() => new Function(`return ${src.replace(/\}\)\(\{"a":1\}\)$/, '})')}`)).not.toThrow();
    }
  });
});
