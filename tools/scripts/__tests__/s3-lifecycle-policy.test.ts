/**
 * PRC-M366 — the bucket lifecycle policy must target the object tag the
 * storage adapters write (packages/shared/storage), with the same class values.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), 'utf8');

interface Rule {
  ID: string;
  Status: string;
  Filter: { Tag?: { Key: string; Value: string } };
  Expiration?: { Days: number };
  NoncurrentVersionExpiration?: { NoncurrentDays: number };
  Transitions?: { Days: number; StorageClass: string }[];
}

const policy = JSON.parse(read('infrastructure/ops/s3-object-lifecycle.json')) as { Rules: Rule[] };

function tagKey(adapter: string): string {
  const m = /const LIFECYCLE_TAG_KEY = '([^']+)'/.exec(read(adapter));
  if (!m?.[1]) throw new Error(`LIFECYCLE_TAG_KEY not found in ${adapter}`);
  return m[1];
}

function lifecycleClasses(): string[] {
  const m = /export type ObjectLifecycle = ([^;]+);/.exec(
    read('packages/shared/storage/src/types.ts'),
  );
  if (!m?.[1]) throw new Error('ObjectLifecycle union not found');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1] ?? '');
}

describe('S3 object lifecycle policy (PRC-M366)', () => {
  const s3Key = tagKey('packages/shared/storage/src/adapters/s3-adapter.ts');
  const minioKey = tagKey('packages/shared/storage/src/adapters/minio-adapter.ts');

  it('uses the tag key both adapters write', () => {
    expect(s3Key).toBe(minioKey);
    for (const rule of policy.Rules) {
      expect(rule.Status).toBe('Enabled');
      expect(rule.Filter.Tag?.Key, rule.ID).toBe(s3Key);
    }
  });

  it('only filters on lifecycle classes the storage package defines', () => {
    const classes = lifecycleClasses();
    expect(classes).toEqual(expect.arrayContaining(['temporary', 'archive', 'permanent']));
    for (const rule of policy.Rules) {
      expect(classes, rule.ID).toContain(rule.Filter.Tag?.Value);
    }
  });

  it('expires temporary objects and transitions archive objects; permanent has no rule', () => {
    const byValue = new Map(policy.Rules.map((r) => [r.Filter.Tag?.Value, r]));
    const temporary = byValue.get('temporary');
    expect(temporary?.Expiration?.Days).toBeGreaterThan(0);
    expect(temporary?.Transitions).toBeUndefined();
    // On a versioned bucket Expiration only adds a delete marker; the old
    // version must expire too, or temporary data is kept indefinitely.
    expect(temporary?.NoncurrentVersionExpiration?.NoncurrentDays).toBeGreaterThan(0);
    const archive = byValue.get('archive');
    expect(archive?.Expiration).toBeUndefined();
    expect(archive?.Transitions?.[0]?.StorageClass).toMatch(
      /^(GLACIER_IR|GLACIER|DEEP_ARCHIVE|STANDARD_IA)$/,
    );
    expect(byValue.has('permanent')).toBe(false);
  });
});
