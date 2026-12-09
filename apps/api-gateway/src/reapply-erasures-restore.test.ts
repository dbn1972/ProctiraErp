/**
 * AIT-T10-003: the restore path re-applies completed erasures. pg-restore.sh runs
 * tools/scripts/reapply-erasures.mjs (which runs src/reapply-erasures-cli.ts) when a source
 * database is given, after pg_restore and before the final OK.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const code = (file: string) =>
  readFileSync(join(ROOT, file), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*(#|\/\/|\*|\/\*\*)/.test(l))
    .join('\n');

describe('restore re-applies erasures (AIT-T10-003)', () => {
  it('pg-restore.sh runs the re-apply step when ERASURE_SOURCE_DATABASE_URL is set', () => {
    const sh = code('tools/scripts/pg-restore.sh');
    expect(sh).toContain('if [[ -n "${ERASURE_SOURCE_DATABASE_URL:-}" ]]; then');
    expect(sh).toContain('node "$ROOT/tools/scripts/reapply-erasures.mjs"');
    expect(sh.indexOf('pg_restore \\')).toBeLessThan(sh.indexOf('reapply-erasures.mjs'));
    expect(sh.indexOf('reapply-erasures.mjs')).toBeLessThan(sh.indexOf('==> Restore OK'));
  });

  it('the wrapper runs this package CLI and refuses without both database URLs', () => {
    expect(code('tools/scripts/reapply-erasures.mjs')).toContain("'src/reapply-erasures-cli.ts'");
    const r = spawnSync(process.execPath, [join(ROOT, 'tools/scripts/reapply-erasures.mjs')], {
      env: { PATH: process.env['PATH'] ?? '' },
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/DATABASE_URL is required/);
  });
});
