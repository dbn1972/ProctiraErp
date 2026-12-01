import { describe, expect, it } from 'vitest';

import { deletesByAge, readsConsent, stripComments } from './lifecycle.js';
import { scriptReappliesErasure } from './sinks/backup.js';

describe('t10 static design checks match code, not comments or docs', () => {
  it('stripComments removes shell, SQL and TS comments but keeps URLs', () => {
    expect(stripComments('# re-apply erasure\necho ok # note', 'x.sh')).toBe('\necho ok ');
    expect(stripComments('SELECT 1; -- FROM x\n/* y */', 'x.sql')).toBe('SELECT 1; \n ');
    expect(stripComments("const u = 'http://a'; // hasConsent(x)", 'x.ts')).toBe(
      "const u = 'http://a'; ",
    );
  });

  it('restore re-apply needs executable script code, not a sentence or comment', () => {
    expect(scriptReappliesErasure('# re-apply completed erasures after restore', 'r.sh')).toBe(
      false,
    );
    expect(scriptReappliesErasure('# SELECT id FROM privacy_erasure_requests', 'r.sh')).toBe(false);
    expect(scriptReappliesErasure('echo "re-apply erasure manually"', 'r.sh')).toBe(false);
    expect(
      scriptReappliesErasure(
        'psql -c "SELECT subject_id FROM privacy_erasure_requests WHERE status=\'completed\'"',
        'r.sh',
      ),
    ).toBe(true);
    expect(scriptReappliesErasure('node tools/scripts/reapply-erasures.mjs', 'r.sh')).toBe(true);
  });

  it('a consent consumer needs a consent read in code', () => {
    expect(readsConsent('// TODO: check hasConsent(student) before sending', 'a.ts')).toBe(false);
    expect(readsConsent('/** reads parent_consents */\nexport const x = 1;', 'a.ts')).toBe(false);
    expect(readsConsent("const kinds = ['parent_consents'];", 'a.ts')).toBe(false);
    expect(readsConsent('export function hasConsent(id: string) {}', 'a.ts')).toBe(false);
    expect(readsConsent('if (!(await repo.hasConsent(id, "photo"))) return;', 'a.ts')).toBe(true);
    expect(
      readsConsent('const r = await db.query(`SELECT * FROM student_consents`);', 'a.ts'),
    ).toBe(true);
  });

  it('a retention enforcer needs an uncommented age-based DELETE', () => {
    const sql = "DELETE FROM notifications WHERE created_at < now() - interval '1 year'";
    expect(deletesByAge(sql, 'job.ts', 'notifications')).toBe(true);
    expect(deletesByAge(`// ${sql}`, 'job.ts', 'notifications')).toBe(false);
    expect(deletesByAge(`-- ${sql}`, 'job.sql', 'notifications')).toBe(false);
    expect(deletesByAge(`# ${sql}`, 'job.sh', 'notifications')).toBe(false);
    // The audit archival routine (db/sql/291) compares occurred_at with a cutoff parameter.
    const archival = `EXECUTE format('WITH moved AS (\n  DELETE FROM audit_log_entries\n   WHERE tenant_id = $1 AND occurred_at < $2')`;
    expect(deletesByAge(archival, '291.sql', 'audit_log_entries')).toBe(true);
  });
});
