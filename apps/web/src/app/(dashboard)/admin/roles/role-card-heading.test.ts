import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// AIT-T11-016 (WCAG 1.4.4 Resize Text): at 200 % zoom the role-card headings on /admin/roles
// ("Admissions Officer", "Board Regional Officer", ...) were cut off by `truncate`. The t11
// zoom check measures the clipping live; this pins the heading classes in the page source.
describe('/admin/roles role-card heading', () => {
  const source = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
  const heading = source.match(/<h2 className="([^"]*)">\{role\.name\}<\/h2>/);

  it('wraps the role name and does not truncate it', () => {
    expect(heading).not.toBeNull();
    const classes = heading![1]!.split(/\s+/);
    expect(classes).not.toContain('truncate');
    expect(classes).toContain('break-words');
  });
});
