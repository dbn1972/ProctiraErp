/**
 * AIT-T11-007 — palette colours flagged by axe color-contrast now meet WCAG
 * 2.2 AA (4.5:1) for their small text: the document Verify button (white on
 * green, was green-600 at 3.29:1) and the staff allocation total near the
 * cap (amber text on white, was amber-600 at 3.18:1).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import colors from 'tailwindcss/colors';
import { describe, expect, it } from 'vitest';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const SRC = join(__dirname, '..', '..', '..');

describe('palette contrast (AIT-T11-007)', () => {
  it('Verify button: white on green clears 4.5:1', () => {
    const tsx = readFileSync(
      join(SRC, 'features/scholarships/components/application-documents-panel.tsx'),
      'utf8',
    );
    const verify = tsx.match(
      /className="([^"]*)"\s+disabled=\{pending\}\s+data-testid=\{`document-verify-/,
    );
    expect(verify?.[1]).toContain('bg-green-700');
    expect(contrast('#ffffff', colors.green[700])).toBeGreaterThanOrEqual(4.5);
  });

  it('allocation total near the cap: amber text on white clears 4.5:1', () => {
    const tsx = readFileSync(
      join(SRC, 'app/(dashboard)/staff/[id]/assignments/new/page.tsx'),
      'utf8',
    );
    expect(tsx).toContain("nearCap ? 'text-amber-700 dark:text-amber-400'");
    expect(contrast(colors.amber[700], '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });
});
