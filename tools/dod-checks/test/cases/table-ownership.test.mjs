/**
 * PRC-M409: the table → service registry is generated from
 * db/runtime-table-privileges.json and CODEOWNERS, and cross-service-joins
 * uses it for tables without a service prefix.
 */
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { runCrossServiceJoinsCheck } from '../../src/checks/cross-service-joins.mjs';
import {
  buildTableOwnership,
  codeownersFor,
  loadRuntimeTables,
  parseCodeowners,
} from '../../src/lib/table-ownership.mjs';
import { withBackendFixture } from './fixture-utils.mjs';

export const title = 'table-ownership registry from table privileges + CODEOWNERS (PRC-M409)';

const PRIVILEGES = {
  version: 1,
  tables: {
    enrollments: 'dml',
    sections: 'dml',
    notifications: 'dml',
    untouched_catalogue: 'select_insert',
  },
};

const CODEOWNERS = `*                          @default-owner
packages/backend/student/  @student-team # trailing comment
`;

const FILES = {
  'student/src/pg-enrollments.ts': `export const sql = 'INSERT INTO enrollments (id) VALUES ($1)';
export const upd = \`UPDATE public."enrollments" SET x = 1\`;
`,
  'timetable/src/pg-sections.ts': "export const s = 'DELETE FROM sections WHERE id = $1';\n",
  'notification/src/pg.ts': "export const n = 'INSERT INTO notifications (id) VALUES ($1)';\n",
  'privacy/src/erase.ts': "export const e = 'DELETE FROM notifications WHERE user_id = $1';\n",
  'report/src/providers.ts': `export class P {
  constructor(private pool: any) {}
  async a(t: string) {
    return this.pool.query('SELECT e.id FROM enrollments e JOIN sections s ON s.id = e.section_id WHERE e.tenant_id = $1', [t]);
  }
  async b(t: string) {
    return this.pool.query('SELECT n.id FROM notifications n JOIN untouched_catalogue c ON c.id = n.c WHERE n.tenant_id = $1', [t]);
  }
}
`,
  'student/src/own.ts': `export class Q {
  constructor(private pool: any) {}
  async a(t: string) {
    return this.pool.query('SELECT e.id FROM enrollments e JOIN enrollments f ON f.id = e.id WHERE e.tenant_id = $1', [t]);
  }
}
`,
};

async function withSources(fn) {
  return withBackendFixture(FILES, async (backendDir) => {
    const root = dirname(dirname(backendDir));
    const tablePrivilegesFile = join(root, 'runtime-table-privileges.json');
    const codeownersFile = join(root, 'CODEOWNERS');
    await writeFile(tablePrivilegesFile, JSON.stringify(PRIVILEGES), 'utf8');
    await writeFile(codeownersFile, CODEOWNERS, 'utf8');
    return fn({ backendDir, tablePrivilegesFile, codeownersFile });
  });
}

export async function run() {
  const results = [];

  const rules = parseCodeowners(CODEOWNERS);
  results.push({
    name: 'CODEOWNERS: last matching rule wins; comments are ignored',
    ok:
      codeownersFor('packages/backend/student/', rules).join() === '@student-team' &&
      codeownersFor('packages/backend/report/', rules).join() === '@default-owner',
    message: JSON.stringify(rules),
  });

  const live = loadRuntimeTables();
  results.push({
    name: 'the live db/runtime-table-privileges.json loads as the table universe',
    ok: live.size > 100 && live.has('enrollments'),
    message: `size=${live.size}`,
  });

  const registry = await withSources((opts) => buildTableOwnership(opts));
  const row = (t) => registry.get(t);
  results.push({
    name: 'single writer owns the table and carries its CODEOWNERS owners',
    ok:
      row('enrollments')?.service === 'student' &&
      row('enrollments')?.status === 'owned' &&
      row('enrollments')?.codeowners.join() === '@student-team' &&
      row('sections')?.service === 'timetable' &&
      row('sections')?.codeowners.join() === '@default-owner',
    message: JSON.stringify([...registry]),
  });
  results.push({
    name: 'several writers make a table shared; no writer makes it unowned',
    ok:
      row('notifications')?.service === null &&
      row('notifications')?.status === 'shared' &&
      row('notifications')?.writers.join() === 'notification,privacy' &&
      row('untouched_catalogue')?.status === 'unowned' &&
      registry.size === 4,
    message: JSON.stringify([...registry]),
  });

  const findings = (await withSources((opts) => runCrossServiceJoinsCheck(opts))).findings;
  const registryHits = findings.filter((f) => /table-ownership registry/.test(f.message));
  results.push({
    name: 'unprefixed JOIN across owners is reported (warning) for each foreign table',
    ok:
      registryHits.length === 2 &&
      registryHits.every((f) => f.severity === 'warning' && /"report"/.test(f.message)) &&
      registryHits.some((f) => /"enrollments".*"student"/.test(f.message)) &&
      registryHits.some((f) => /"sections".*"timetable"/.test(f.message)),
    message: JSON.stringify(findings),
  });
  results.push({
    name: 'shared, unowned and same-service tables are not attributed',
    ok:
      !findings.some((f) => /notifications|untouched_catalogue/.test(f.message)) &&
      !findings.some((f) => /student\/src\/own\.ts/.test(f.file)),
    message: JSON.stringify(findings),
  });

  return results;
}
