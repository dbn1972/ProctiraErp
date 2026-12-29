// Per-phase durations from the epoch-stamped runner logs (phase-ledger files only).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const M = join(process.argv[2], 'evidence/migrate');
const out = {};
for (const f of readdirSync(M)
  .filter((x) => x.endsWith('.sql.log'))
  .sort()) {
  const lines = readFileSync(join(M, f), 'utf8').split('\n').filter(Boolean);
  const marks = [];
  for (const l of lines) {
    const ts = Number(l.slice(0, l.indexOf(' ')));
    const m = l.match(/==> Applying phase (\d+)/);
    if (m) marks.push({ phase: Number(m[1]), ts });
    else if (/==> Domain SQL apply complete/.test(l)) marks.push({ phase: 'end', ts });
  }
  if (marks.length < 2) continue;
  out[f.replace('.log', '')] = marks
    .slice(0, -1)
    .map((m, i) => ({ phase: m.phase, s: Math.round((marks[i + 1].ts - m.ts) * 1000) / 1000 }));
}
writeFileSync(join(process.argv[2], 'evidence/phases.json'), JSON.stringify(out, null, 2));
for (const [k, v] of Object.entries(out))
  console.log(k, v.map((p) => `${p.phase}:${p.s}`).join(' '));
