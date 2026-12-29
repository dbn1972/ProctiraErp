/**
 * Owner decisions 2026-11-21: unused workflow code is deleted rather than kept
 * as exported-but-unwired API.
 *
 * - PRC-L598: CachedWorkflowRepository had no constructor call anywhere and no
 *   runtime Redis CacheClient to back it.
 * - PRC-L397: AssignmentService (and the areaHierarchyResolver option that
 *   decorated it) had no caller, and the three response schemas were never
 *   attached to a route. Deleting them changes no response shape.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import * as workflow from './index.js';
import { InMemoryWorkflowRepository } from './in-memory-repository.js';
import * as schemas from './schemas.js';
import { workflowPlugin } from './workflow-plugin.js';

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

  it('PRC-L397: the unused AssignmentService is gone and never decorated', async () => {
    expect(Object.keys(workflow)).not.toContain('AssignmentService');
    expect(Object.keys(workflow)).not.toContain('InMemoryAreaHierarchyResolver');
    expect(existsSync(join(SRC, 'assignment-service.ts'))).toBe(false);

    const app = Fastify();
    await app.register(workflowPlugin, { repository: new InMemoryWorkflowRepository() });
    await app.ready();
    try {
      expect(app.hasDecorator('workflowService')).toBe(true);
      expect(app.hasDecorator('assignmentService')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('PRC-L397: response schemas that no route used are no longer exported', () => {
    for (const name of [
      'TransitionAuditResponseSchema',
      'WorkflowInstanceResponseSchema',
      'WorkflowDefinitionResponseSchema',
    ]) {
      expect(Object.keys(workflow), name).not.toContain(name);
      expect(Object.keys(schemas), name).not.toContain(name);
    }
    // Request/query schemas the routes validate with stay exported.
    expect(Object.keys(workflow)).toContain('WorkflowDefinitionListQuerySchema');
    expect(Object.keys(workflow)).toContain('CreateWorkflowDefinitionSchema');
  });
});
