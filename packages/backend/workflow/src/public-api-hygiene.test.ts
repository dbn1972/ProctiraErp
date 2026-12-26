/**
 * Owner decisions 2026-11-21: unused workflow code is deleted rather than kept
 * as exported-but-unwired API.
 *
 * - PRC-L598: CachedWorkflowRepository had no constructor call anywhere and no
 *   runtime Redis CacheClient to back it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as workflow from './index.js';

const SRC = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
};

describe('workflow public API hygiene', () => {
  it('PRC-L598: the unused CachedWorkflowRepository decorator is gone', () => {
    expect(Object.keys(workflow)).not.toContain('CachedWorkflowRepository');
    expect(existsSync(join(SRC, 'cached-workflow-repository.ts'))).toBe(false);
    expect(PKG.dependencies ?? {}).not.toHaveProperty('@proctira/cache');
  });
});
