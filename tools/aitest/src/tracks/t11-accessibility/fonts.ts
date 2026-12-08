/**
 * Indic and Arabic font coverage of the test browser. Chromium on Linux draws
 * text with fontconfig fonts, so `fc-list :lang=<locale>` lists the families
 * that can render each locale. Locally `install-fonts.sh` puts pinned Noto
 * fonts in ~/.local/share/fonts/proctira-aitest (no sudo); CI installs
 * fonts-noto-core and fonts-indic (aitest-scheduled.yml).
 */
import { execFileSync } from 'node:child_process';

import { INDIC_LOCALES, type IndicLocale } from './screens.js';

/** Parses `fc-list : family` output; a line may list several names ("A,B"). */
export function parseFcFamilies(out: string): string[] {
  const set = new Set<string>();
  for (const line of out.split('\n')) {
    for (const name of line.split(',')) {
      const n = name.trim();
      if (n) set.add(n);
    }
  }
  return [...set].sort();
}

export type FontCoverage = Record<IndicLocale, string[]>;

export function fontCoverage(
  run: (args: string[]) => string = (args) =>
    execFileSync('fc-list', args, { encoding: 'utf8', timeout: 60_000 }),
): FontCoverage {
  const out = {} as FontCoverage;
  for (const l of INDIC_LOCALES) {
    try {
      out[l] = parseFcFamilies(run([`:lang=${l}`, 'family']));
    } catch {
      out[l] = [];
    }
  }
  return out;
}

export function missingLocales(c: FontCoverage): IndicLocale[] {
  return INDIC_LOCALES.filter((l) => (c[l] ?? []).length === 0);
}
