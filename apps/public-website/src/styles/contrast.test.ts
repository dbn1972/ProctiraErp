/**
 * AIT-T11-006 — the accent status badges on /compliance and /installation
 * (text on a 15 % accent tint) meet WCAG 2.2 AA (4.5:1): they use
 * --accent-strong, because --accent text on that tint measured 3.74:1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'globals.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const token = (name: string): string => {
  const m = css.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!m) throw new Error(`no ${name}`);
  return m[1]!.trim();
};

type Rgb = [number, number, number];
function rgb(hsl: string): Rgb {
  const [h, s, l] = hsl.split(/\s+/).map((v) => parseFloat(v)) as Rgb;
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
const lum = (c: Rgb) => {
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

describe('accent badge contrast (AIT-T11-006)', () => {
  it('--accent-strong on a 15 % accent tint clears 4.5:1', () => {
    const background = rgb(token('--background'));
    const accent = rgb(token('--accent'));
    const tint = accent.map((c, i) => 0.15 * c + 0.85 * background[i]!) as Rgb;
    expect(contrast(rgb(token('--accent-strong')), tint)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['compliance', 'installation'])('/%s badges use text-accent-strong', (page) => {
    const tsx = readFileSync(join(__dirname, '..', 'app', page, 'page.tsx'), 'utf8');
    expect(tsx).toContain('bg-accent/15 px-3 py-1 text-xs font-semibold text-accent-strong');
    expect(tsx).not.toMatch(/bg-accent\/15[^"]*text-accent"/);
  });
  it('/installation terminal label (primary-foreground/70 on primary) clears 4.5:1', () => {
    // The code cards' "terminal" label used primary-foreground/50 on the navy primary (3.84:1).
    const background = rgb(token('--primary'));
    const foreground = rgb(token('--primary-foreground'));
    const label = foreground.map((c, i) => 0.7 * c + 0.3 * background[i]!) as Rgb;
    expect(contrast(label, background)).toBeGreaterThanOrEqual(4.5);
    const tsx = readFileSync(join(__dirname, '..', 'app', 'installation', 'page.tsx'), 'utf8');
    expect(tsx).toContain('tracking-wider text-primary-foreground/70">');
    expect(tsx).not.toContain('tracking-wider text-primary-foreground/50');
  });
});
