/**
 * AIT-T05-004 — web record-id checks accept every UUID version the gateway accepts.
 *
 * Seeded students have v5 ids (uuid_generate_v5, db/seeds/006). The gateway
 * accepts them since UATENV-D35; the web forms still refused them with a
 * v4-only pattern before the request was sent.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { examinationCenterFormSchema } from './examination-schema';
import { studentSiblingSchema } from './student-360-schema';
import { isUuid, UUID_RE } from './uuid';

const SEEDED_V5_STUDENT = '0047ad5f-0b1b-5604-9d1e-1c3f5a7b9d2e';
const V4 = '55555555-5555-4555-8555-555555555555';
const V7 = '01890a5d-ac96-774b-bcce-b302099a8057';
const V1 = 'c232ab00-9414-11ec-b3c8-9f6bdeced846';

const repoRoot = resolve(__dirname, '../../../../..');
const webSrc = join(repoRoot, 'apps/web/src');

describe('UUID_RE (AIT-T05-004)', () => {
  it('accepts UUID versions 1-8 with the RFC variant', () => {
    for (const id of [SEEDED_V5_STUDENT, V4, V7, V1, V4.toUpperCase()]) {
      expect(isUuid(id), id).toBe(true);
    }
  });

  it('rejects malformed ids, version 0/9 and a non-RFC variant', () => {
    for (const id of [
      '',
      'not-a-uuid',
      '00000000-0000-0000-0000-000000000000',
      '55555555-5555-9555-8555-555555555555',
      '55555555-5555-4555-c555-555555555555',
      `${V4}0`,
      ` ${V4}`,
    ]) {
      expect(isUuid(id), id).toBe(false);
    }
  });

  it('matches the gateway UuidSchema pattern', () => {
    const source = readFileSync(
      join(repoRoot, 'packages/shared/validation/src/schemas/uuid.ts'),
      'utf8',
    );
    const pattern = /pattern:\s*'([^']+)'/.exec(source)?.[1];
    expect(pattern).toBeDefined();
    expect(UUID_RE.source).toBe(pattern);
  });

  it('lets seeded (v5) ids through the shared form schemas', () => {
    expect(
      examinationCenterFormSchema.safeParse({
        name: 'Main hall',
        code: 'MH',
        institutionId: SEEDED_V5_STUDENT,
        capacity: 40,
      }).success,
    ).toBe(true);
    expect(studentSiblingSchema.safeParse({ siblingId: SEEDED_V5_STUDENT }).success).toBe(true);
  });

  it('leaves no v4-only record-id pattern in apps/web/src', () => {
    // Client-minted keys stay v4 on purpose; tests may assert generated v4 values.
    const allowed = new Set(['lib/fees/validation.ts', 'lib/sync/idempotencyKey.ts']);
    const v4Only = /4\[0-9a-f\]\{3\}-\[89ab\]/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name) || /\.test\.(ts|tsx)$/.test(name)) continue;
        const rel = relative(webSrc, path);
        if (allowed.has(rel)) continue;
        if (v4Only.test(readFileSync(path, 'utf8'))) offenders.push(rel);
      }
    };
    walk(webSrc);
    expect(offenders).toEqual([]);
  });
});
