import { describe, expect, it } from 'vitest';
import {
  analyseNames,
  analyseTabWalk,
  classifyLoad,
  focusIndicatorVisible,
  focusOrderReversals,
  glyphsRendered,
  isClipped,
  maxCssTimeSeconds,
  motionViolations,
  offscreen,
  reflowOverflow,
  scriptCharCount,
  type FocusStyle,
  type TabStop,
} from './checks.js';

const plain: FocusStyle = {
  outlineStyle: 'none',
  outlineWidth: '0px',
  outlineColor: 'rgb(0, 0, 0)',
  boxShadow: 'none',
  borderColor: 'rgb(200, 200, 200) rgb(200, 200, 200)',
  backgroundColor: 'rgb(255, 255, 255)',
  color: 'rgb(0, 0, 0)',
  textDecorationLine: 'none',
};

const stop = (k: string, x: number, y: number, extra: Partial<TabStop> = {}): TabStop => ({
  k,
  desc: `el${k}`,
  rect: { x, y, w: 80, h: 20 },
  landmark: 'main:0',
  ...extra,
});

describe('focusIndicatorVisible', () => {
  it('sees an outline, a ring (box-shadow), a border or a colour change', () => {
    expect(
      focusIndicatorVisible(plain, { ...plain, outlineStyle: 'solid', outlineWidth: '2px' }),
    ).toBe(true);
    expect(
      focusIndicatorVisible(plain, { ...plain, boxShadow: 'rgb(0, 0, 255) 0px 0px 0px 2px' }),
    ).toBe(true);
    expect(
      focusIndicatorVisible(plain, { ...plain, borderColor: 'rgb(0, 0, 255) rgb(0, 0, 255)' }),
    ).toBe(true);
    expect(focusIndicatorVisible(plain, { ...plain, backgroundColor: 'rgb(240, 240, 255)' })).toBe(
      true,
    );
  });

  it('fails when nothing changes, or the outline is zero width', () => {
    expect(focusIndicatorVisible(plain, { ...plain })).toBe(false);
    expect(
      focusIndicatorVisible(plain, { ...plain, outlineStyle: 'solid', outlineWidth: '0px' }),
    ).toBe(false);
  });

  it('accepts a ring drawn on the parent (focus-within wrappers)', () => {
    const parentFocused = { ...plain, boxShadow: 'rgb(0, 0, 255) 0px 0px 0px 2px' };
    expect(focusIndicatorVisible(plain, plain, plain, parentFocused)).toBe(true);
  });
});

describe('analyseTabWalk', () => {
  it('completes when focus leaves the page and comes back', () => {
    expect(analyseTabWalk([stop('0', 0, 0), stop('1', 0, 40), { body: true }]).completed).toBe(
      false,
    );
    const w = analyseTabWalk([stop('0', 0, 0), stop('1', 0, 40), { body: true }, stop('0', 0, 0)]);
    expect(w).toEqual({ visited: ['0', '1'], completed: true });
    expect(analyseTabWalk([stop('0', 0, 0), { body: true }, { body: true }]).completed).toBe(true);
  });

  it('covers elements before an autofocused field after the wrap', () => {
    const w = analyseTabWalk([
      stop('2', 0, 80),
      stop('3', 0, 120),
      { body: true },
      stop('0', 0, 0),
      stop('1', 0, 40),
      stop('2', 0, 80),
    ]);
    expect(w).toEqual({ visited: ['2', '3', '0', '1'], completed: true });
  });

  it('completes when focus wraps to the first stop', () => {
    expect(analyseTabWalk([stop('0', 0, 0), stop('1', 0, 40), stop('0', 0, 0)]).completed).toBe(
      true,
    );
  });

  it('reports a loop in a non-modal region as a trap', () => {
    const w = analyseTabWalk([
      stop('0', 0, 0),
      stop('1', 0, 40),
      stop('2', 0, 80),
      stop('1', 0, 40),
    ]);
    expect(w.completed).toBe(false);
    expect(w.trap).toEqual({ at: 'el1', cycle: ['1', '2'] });
  });

  it('does not call a loop inside a modal dialog a trap', () => {
    const d = { inDialog: true };
    const w = analyseTabWalk([stop('0', 0, 0, d), stop('1', 0, 40, d), stop('0', 0, 0, d)]);
    expect(w.trap).toBeUndefined();
    const w2 = analyseTabWalk([
      stop('5', 0, 0),
      stop('0', 0, 0, d),
      stop('1', 0, 40, d),
      stop('0', 0, 0, d),
    ]);
    expect(w2.trap).toBeUndefined();
    expect(w2.completed).toBe(true);
  });

  it('allows a date input to keep focus over its segments but not forever', () => {
    const seg = [
      stop('0', 0, 0),
      stop('1', 0, 40),
      stop('1', 0, 40),
      stop('1', 0, 40),
      stop('2', 0, 80),
      { body: true },
      stop('0', 0, 0),
    ];
    expect(analyseTabWalk(seg).completed).toBe(true);
    const dtl = [
      stop('0', 0, 0),
      ...Array.from({ length: 7 }, () => stop('1', 0, 40)),
      { body: true },
      stop('0', 0, 0),
    ];
    expect(analyseTabWalk(dtl).completed).toBe(true);
    const stuck = [stop('0', 0, 0), ...Array.from({ length: 10 }, () => stop('1', 0, 40))];
    expect(analyseTabWalk(stuck).stuck).toBe('el1');
  });
});

describe('focusOrderReversals', () => {
  it('passes a top-to-bottom, left-to-right walk and a jump to the next column', () => {
    const stops = [
      stop('0', 0, 0),
      stop('1', 100, 0),
      stop('2', 0, 40),
      stop('3', 0, 80),
      stop('4', 300, 0),
    ];
    expect(focusOrderReversals(stops)).toEqual([]);
  });

  it('reports jumping up inside the same column', () => {
    const r = focusOrderReversals([stop('0', 0, 80), stop('1', 10, 0)]);
    expect(r).toEqual([{ from: 'el0', to: 'el1', kind: 'up-in-column' }]);
  });

  it('reports going backwards inside a row, mirrored for RTL', () => {
    const row = [stop('0', 200, 0), stop('1', 0, 0)];
    expect(focusOrderReversals(row)[0]?.kind).toBe('backwards-in-row');
    expect(focusOrderReversals(row, 'rtl')).toEqual([]);
    expect(focusOrderReversals([stop('0', 0, 0), stop('1', 200, 0)], 'rtl')[0]?.kind).toBe(
      'backwards-in-row',
    );
  });

  it('ignores the jump back to the top after focus wraps round the page', () => {
    expect(
      focusOrderReversals([stop('0', 0, 0), stop('1', 0, 80), { body: true }, stop('0', 0, 0)]),
    ).toEqual([]);
  });

  it('ignores pairs across landmarks and fixed or dialog stops', () => {
    expect(focusOrderReversals([stop('0', 0, 80), stop('1', 0, 0, { landmark: 'nav:0' })])).toEqual(
      [],
    );
    expect(focusOrderReversals([stop('0', 0, 80), stop('1', 0, 0, { fixed: true })])).toEqual([]);
  });
});

describe('analyseNames', () => {
  it('finds unnamed controls and images and counts landmarks and h1', () => {
    const n = analyseNames([
      { role: 'button', name: '', ignored: false },
      { role: 'button', name: 'Save', ignored: false },
      { role: 'link', name: '  ', ignored: false },
      { role: 'button', name: '', ignored: true },
      { role: 'image', name: '', ignored: false },
      { role: 'main', name: '', ignored: false },
      { role: 'navigation', name: 'Primary', ignored: false },
      { role: 'heading', name: 'Students', ignored: false, level: 1 },
      { role: 'heading', name: 'Filters', ignored: false, level: 2 },
    ]);
    expect(n.unnamedControls.map((c) => c.role)).toEqual(['button', 'link']);
    expect(n.unnamedImages).toHaveLength(1);
    expect([n.mainCount, n.navCount, n.h1Count]).toEqual([1, 1, 1]);
  });
});

describe('zoom checks', () => {
  it('measures document overflow', () => {
    expect(reflowOverflow({ scrollWidth: 640, clientWidth: 640 })).toBe(0);
    expect(reflowOverflow({ scrollWidth: 900, clientWidth: 640 })).toBe(260);
  });

  it('flags text cut off by overflow hidden unless a title carries it', () => {
    const box = {
      desc: 'button',
      scrollWidth: 120,
      clientWidth: 80,
      scrollHeight: 20,
      clientHeight: 20,
      overflowX: 'hidden',
      overflowY: 'visible',
      hasTitle: false,
    };
    expect(isClipped(box)).toBe(true);
    expect(isClipped({ ...box, hasTitle: true })).toBe(false);
    expect(isClipped({ ...box, overflowX: 'visible' })).toBe(false);
    expect(isClipped({ ...box, scrollWidth: 81 })).toBe(false);
    expect(isClipped({ ...box, scrollWidth: 80, overflowY: 'clip', scrollHeight: 40 })).toBe(true);
  });

  it('flags controls outside the viewport unless they sit in a scroller', () => {
    expect(offscreen({ x: 600, y: 0, w: 80, h: 20 }, 640, false)).toBe(true);
    expect(offscreen({ x: 600, y: 0, w: 80, h: 20 }, 640, true)).toBe(false);
    expect(offscreen({ x: 10, y: 0, w: 80, h: 20 }, 640, false)).toBe(false);
    expect(offscreen({ x: -5, y: 0, w: 1, h: 1 }, 640, false)).toBe(false);
  });
});

describe('motion checks', () => {
  it('parses CSS time lists', () => {
    expect(maxCssTimeSeconds('0s, 150ms, 0.3s')).toBeCloseTo(0.3);
    expect(maxCssTimeSeconds('none')).toBe(0);
  });

  it('flags running animations longer than 0.1 s', () => {
    const v = motionViolations([
      { desc: 'spinner', name: 'spin', durationMs: 1000, iterations: null, playState: 'running' },
      { desc: 'fade', name: 'fade', durationMs: 50, iterations: 1, playState: 'running' },
      { desc: 'done', name: 'pulse', durationMs: 2000, iterations: 1, playState: 'finished' },
    ]);
    expect(v.map((a) => a.desc)).toEqual(['spinner']);
  });
});

describe('Indian-language checks', () => {
  it('counts characters of the locale script', () => {
    expect(scriptCharCount('Students छात्र', 'hi')).toBe(5); // छ ा त ् र
    expect(scriptCharCount('மாணவர்கள்', 'ta')).toBeGreaterThan(5);
    expect(scriptCharCount('Students', 'ta')).toBe(0);
    expect(scriptCharCount('الطلاب', 'ar')).toBe(6);
  });

  it('needs a font that supports the script to have drawn glyphs', () => {
    const capable = new Set(['Noto Sans Devanagari']);
    expect(
      glyphsRendered(
        [
          { familyName: 'Inter', glyphCount: 4 },
          { familyName: 'Noto Sans Devanagari', glyphCount: 6 },
        ],
        capable,
      ),
    ).toBe(true);
    expect(glyphsRendered([{ familyName: 'DejaVu Sans', glyphCount: 6 }], capable)).toBe(false);
    expect(glyphsRendered([{ familyName: 'Noto Sans Devanagari', glyphCount: 0 }], capable)).toBe(
      false,
    );
  });
});

describe('classifyLoad', () => {
  const base = {
    status: 200,
    finalPath: '/students',
    requestedPath: '/students',
    signedIn: true,
    text: 'Students',
  };
  it('separates rendered, bounced, broken, missing and denied screens', () => {
    expect(classifyLoad(base)).toBe('ok');
    expect(classifyLoad({ ...base, finalPath: '/login' })).toBe('login-redirect');
    expect(
      classifyLoad({ ...base, finalPath: '/login', requestedPath: '/login', signedIn: false }),
    ).toBe('ok');
    expect(classifyLoad({ ...base, status: 502 })).toBe('server-error');
    expect(classifyLoad({ ...base, status: 404 })).toBe('not-found');
    expect(classifyLoad({ ...base, text: 'Access denied. You need the fees role.' })).toBe(
      'access-denied',
    );
    expect(classifyLoad({ ...base, text: 'Something went wrong' })).toBe('server-error');
  });
});
