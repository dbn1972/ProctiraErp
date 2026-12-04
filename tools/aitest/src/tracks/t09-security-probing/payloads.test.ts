import { describe, expect, it } from 'vitest';
import {
  allPayloads,
  bodyPayloads,
  INJECTION_CLASSES,
  isReflected,
  looksLikeFormula,
  payloadsFor,
  REFLECT_MARKER,
  splitCsvLine,
  unsafeFormulaCells,
} from './payloads.js';

describe('t09 payload corpus', () => {
  it('covers every injection class with at least one payload and unique ids', () => {
    const ids = new Set<string>();
    for (const cls of INJECTION_CLASSES) {
      expect(payloadsFor(cls).length, cls).toBeGreaterThan(0);
      for (const p of payloadsFor(cls)) {
        expect(p.cls).toBe(cls);
        expect(ids.has(p.id)).toBe(false);
        ids.add(p.id);
      }
    }
    expect(allPayloads().length).toBe(ids.size);
  });

  it('includes the required classes from the track plan', () => {
    for (const cls of [
      'sql',
      'nosql',
      'header',
      'template',
      'csv-formula',
      'path-traversal',
      'oversized',
      'unicode',
    ] as const) {
      expect(INJECTION_CLASSES).toContain(cls);
    }
  });

  it('time-based SQLi payloads declare a sleep window', () => {
    for (const p of payloadsFor('sql-sleep')) expect(p.sleepSeconds).toBeGreaterThan(0);
  });

  it('bodyPayloads drops the megabyte oversized string', () => {
    expect(bodyPayloads().some((p) => p.value.length > 64 * 1024)).toBe(false);
    expect(allPayloads().some((p) => p.value.length > 64 * 1024)).toBe(true);
  });

  it('isReflected matches a marker and treats SSTI 49 only when the template is gone', () => {
    const xss = { id: 'x', cls: 'header' as const, value: 'v', marker: `${REFLECT_MARKER}=1` };
    expect(isReflected(`a ${REFLECT_MARKER}=1 b`, xss)).toBe(true);
    expect(isReflected('nothing', xss)).toBe(false);
    const ssti = { id: 't', cls: 'template' as const, value: '{{7*7}}', marker: '49' };
    expect(isReflected('result is 49', ssti)).toBe(true);
    expect(isReflected('echo {{7*7}}', ssti)).toBe(false);
  });

  it('looksLikeFormula flags formula lead characters', () => {
    for (const cell of ['=1+1', '+1', '-1', '@SUM(1)', '\tx', '\rx']) {
      expect(looksLikeFormula(cell), cell).toBe(true);
    }
    for (const cell of ['hello', '1+1', ' =1', '"=1']) {
      expect(looksLikeFormula(cell), cell).toBe(false);
    }
  });

  it('splitCsvLine honours RFC 4180 quoting', () => {
    expect(splitCsvLine('a,b,c')).toEqual(['a', 'b', 'c']);
    expect(splitCsvLine('"a,b",c')).toEqual(['a,b', 'c']);
    expect(splitCsvLine('"he said ""hi""",x')).toEqual(['he said "hi"', 'x']);
  });

  it('unsafeFormulaCells finds un-neutralised cells and ignores quoted-safe ones', () => {
    // A quoted-safe cell is prefixed with a quote so its first visible char is
    // not a formula lead; an un-neutralised =HYPERLINK cell still is.
    const csv = 'name,note\n=HYPERLINK(1),ok\n"\'=safe",fine';
    const hits = unsafeFormulaCells(csv);
    expect(hits.some((h) => h.startsWith('=HYPERLINK'))).toBe(true);
    expect(hits).not.toContain("'=safe");
  });
});
