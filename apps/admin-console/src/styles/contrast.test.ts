/**
 * AIT-T11-005 — admin-console text colours meet WCAG 2.2 AA (4.5:1) in both
 * themes: accent-coloured links use --accent-text (not the --accent fill,
 * 3.03:1 on white), and muted text (inactive tab triggers) clears 4.5:1 on
 * the muted/secondary surface.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'globals.css'), 'utf8');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block`);
  const body = css.slice(start, css.indexOf('}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
  );
}

function rgb(hsl: string): [number, number, number] {
  const [h, s, l] = hsl.split(/\s+/).map((v) => parseFloat(v)) as [number, number, number];
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

function contrast(fg: string, bg: string): number {
  const lum = (c: [number, number, number]) => {
    const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [a, b] = [lum(rgb(fg)), lum(rgb(bg))].sort((x, y) => y - x) as [number, number];
  return (a + 0.05) / (b + 0.05);
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

describe('admin-console text contrast (AIT-T11-005)', () => {
  for (const [theme, selector] of [
    ['light', ':root'],
    ['dark', '.dark'],
  ] as const) {
    const t = block(selector);
    it(`${theme}: accent text and muted text clear 4.5:1`, () => {
      expect(contrast(t['--accent-text']!, t['--background']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--accent-text']!, t['--card']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--muted-foreground']!, t['--muted']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--muted-foreground']!, t['--secondary']!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--muted-foreground']!, t['--background']!)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('uses --accent-text, never the --accent fill, for accent-coloured text', () => {
    const offenders = files(join(__dirname, '..', 'app')).filter((f) =>
      readFileSync(f, 'utf8').includes('text-[hsl(var(--accent))]'),
    );
    expect(offenders).toEqual([]);
  });
});
