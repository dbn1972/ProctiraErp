import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  BUILT_STATUTORY_CODE,
  BUILT_STATUTORY_IDS,
  STATUTORY_CLAIMS,
  STATUTORY_CLAIMS_NOTE,
  STATUTORY_MENTIONS,
} from '@/lib/statutory-claims';

import AboutPage from './about/page';
import CompliancePage from './compliance/page';
import HomePage from './page';
import ProductPage from './product/page';

/**
 * AIT-T13-012 (statutory PR-C8): the website claims only statutory reports that
 * are built. Every claim rests on built t13 inventory ids, every id points at
 * the source file that builds it, the pages print the claims from
 * src/lib/statutory-claims.ts, and nothing unbuilt (CBSE OASIS/SARAS, state
 * portals such as SARAL or Shala Darpan, portal connectors, preconfigured
 * government schemes) or any compliance wording appears.
 */
const repoRoot = resolve(__dirname, '../../../..');

/** t13 statutory inventory ids with no report on main (named only in this test). */
const NOT_BUILT = ['cbse-oasis-saras', 'state-portal'];

function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

const pages = {
  home: textOf(renderToStaticMarkup(createElement(HomePage))),
  product: textOf(renderToStaticMarkup(createElement(ProductPage))),
  about: textOf(renderToStaticMarkup(createElement(AboutPage))),
  compliance: textOf(renderToStaticMarkup(createElement(CompliancePage))),
};

describe('statutory website claims (AIT-T13-012)', () => {
  it('rests every claim on built inventory ids only', () => {
    for (const claim of [...STATUTORY_CLAIMS, ...STATUTORY_MENTIONS]) {
      expect(claim.backedBy.length, claim.id).toBeGreaterThan(0);
      for (const id of claim.backedBy) {
        expect(BUILT_STATUTORY_IDS, `${claim.id} -> ${id}`).toContain(id);
        expect(NOT_BUILT).not.toContain(id);
      }
    }
    expect(BUILT_STATUTORY_IDS.some((id) => NOT_BUILT.includes(id))).toBe(false);
  });

  it('points every built id at an existing source file that defines its builder', () => {
    for (const [id, paths] of Object.entries(BUILT_STATUTORY_CODE)) {
      expect(paths.length, id).toBeGreaterThan(0);
      for (const { file, marker } of paths) {
        const source = readFileSync(resolve(repoRoot, file), 'utf8');
        expect(source, `${id}: ${file}`).toMatch(
          new RegExp(`export (async )?function ${marker}\\b`),
        );
      }
    }
  });

  it('prints the claims list and its upload note on the product page', () => {
    for (const claim of STATUTORY_CLAIMS) expect(pages.product).toContain(claim.text);
    expect(pages.product).toContain(STATUTORY_CLAIMS_NOTE);
    for (const id of ['attendance-point', 'cbse-point', 'nsp-point']) {
      expect(pages.product).toContain(STATUTORY_MENTIONS.find((m) => m.id === id)!.text);
    }
    for (const id of ['schools-point', 'ministry-line', 'summary']) {
      expect(pages.home).toContain(STATUTORY_MENTIONS.find((m) => m.id === id)!.text);
    }
  });

  it('claims nothing unbuilt and no compliance on any page', () => {
    const unbuilt =
      /\boasis\b|\bsaras\b|\bsaral\b|shala[ -]?darpan|digilocker|ekyc|e-kyc|pfms|\bdbt\b|diksha|pre-matric|post-matric|bank-seeding|emis reporting|census-grade|udise\+ ready|mid-day meal counts|first-class connectors/i;
    for (const [name, text] of Object.entries(pages)) {
      expect(text, name).not.toMatch(unbuilt);
    }
    for (const claim of [...STATUTORY_CLAIMS, ...STATUTORY_MENTIONS]) {
      expect(claim.text).not.toMatch(/compliant|certified|official|ready to file|e-?filing/i);
    }
    expect(STATUTORY_CLAIMS_NOTE).not.toMatch(/compliant|certified|official|ready to file/i);
  });
});
