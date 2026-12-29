// T3 analysis: per-migration wall time, blocking-lock episodes (sampler) and probe waits.
// Usage: node analyze.mjs <lane dir>  -> evidence/analysis.json + evidence/analysis.md
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const L = process.argv[2];
const E = join(L, 'evidence');
const jsonl = (p) =>
  readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const windows = jsonl(join(E, 'migrate/windows.jsonl'));
const locks = jsonl(join(E, 'run/locks.jsonl'));
const probe = jsonl(join(E, 'run/probe.jsonl')).filter((r) => r.op);
const marks = Object.fromEntries(
  readFileSync(join(E, 'run/marks.txt'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(.*?) (\d+\.\d+)/);
      return m ? [m[1], Number(m[2])] : [l, null];
    }),
);
const counts = Object.fromEntries(
  readFileSync(join(E, 'counts/pre-migration.tsv'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .map(([t, n]) => [t, Number(n)]),
);
const HOT = [
  'students',
  'enrollments',
  'student_attendance',
  'parent_fee_invoices',
  'parent_fee_payments',
  'grade_entries',
  'audit_log_entries',
  'staff',
  'institutions',
  'tenants',
  'section_meetings',
  'sections',
  'library_loans',
  'library_items',
];
const BIG = Object.entries(counts)
  .filter(([, n]) => n >= 100000)
  .map(([t]) => t);
const hotSet = new Set([...HOT, ...BIG]);
const BLOCKING = new Set([
  'ShareLock',
  'ShareRowExclusiveLock',
  'ExclusiveLock',
  'AccessExclusiveLock',
]);
const blocksReads = (m) => m === 'AccessExclusiveLock';

const t = (s) => Date.parse(s.endsWith('Z') ? s : `${s}Z`) / 1000;

// Episodes: consecutive sightings of (pid, rel, mode, granted) with gaps <= 0.5 s.
const keyOf = (r) => `${r.pid}|${r.rel}|${r.mode}|${r.granted}`;
const ep = new Map();
const episodes = [];
for (const r of locks) {
  if (r.samplerError || !r.rel) continue;
  const ts = t(r.ts);
  const k = keyOf(r);
  const cur = ep.get(k);
  if (cur && ts - cur.last <= 0.5) {
    cur.last = ts;
    cur.n += 1;
  } else {
    if (cur) episodes.push(cur);
    const e = {
      pid: r.pid,
      app: r.app,
      usr: r.usr,
      rel: r.rel,
      kind: r.kind,
      mode: r.mode,
      granted: r.granted,
      first: ts,
      last: ts,
      n: 1,
      q: r.q,
    };
    ep.set(k, e);
  }
}
episodes.push(...ep.values());
for (const e of episodes) e.heldS = Math.round((e.last - e.first) * 1000) / 1000;

const inWin = (ts, w) => ts >= w.runStart && ts <= w.runEnd + 0.5;
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const probeStats = (rows) => {
  const ms = rows.map((r) => r.ms);
  return {
    n: rows.length,
    p50: pct(ms, 50),
    p99: pct(ms, 99),
    max: ms.length ? ms.reduce((a, b) => (b > a ? b : a), -Infinity) : null,
    errors: rows.filter((r) => r.err).length,
  };
};

const idle = probe.filter(
  (r) => t(r.ts) >= marks['probe start'] + 2 && t(r.ts) < marks['migrations start'],
);
const result = { idleBaseline: probeStats(idle), hotTables: [...hotSet].sort(), migrations: [] };
for (const w of windows) {
  const eps = episodes.filter(
    (e) => inWin(e.first, w) && e.usr === 'proctira' && e.granted && BLOCKING.has(e.mode),
  );
  const hotEps = eps.filter((e) => hotSet.has(e.rel));
  const worstHot = hotEps.sort((a, b) => b.heldS - a.heldS)[0] || null;
  const worstAny = [...eps].sort((a, b) => b.heldS - a.heldS)[0] || null;
  const waits = episodes.filter((e) => inWin(e.first, w) && !e.granted);
  const pr = probe.filter((r) => inWin(t(r.ts), w));
  const perTable = {};
  for (const tb of HOT) {
    const rr = pr.filter((r) => r.table === tb);
    perTable[tb] = {
      read: probeStats(rr.filter((r) => r.op === 'read')),
      write: probeStats(rr.filter((r) => r.op === 'write')),
    };
  }
  const worstProbe = pr.reduce((a, r) => (!a || r.ms > a.ms ? r : a), null);
  result.migrations.push({
    file: w.file,
    exit: w.exit,
    applyS:
      w.applyStart && w.applyEnd ? Math.round((w.applyEnd - w.applyStart) * 1000) / 1000 : null,
    runS: Math.round((w.runEnd - w.runStart) * 1000) / 1000,
    blockingLockRels: [...new Set(eps.map((e) => `${e.rel}:${e.mode}`))].length,
    hotBlockingEpisodes: hotEps.map((e) => ({
      rel: e.rel,
      mode: e.mode,
      heldS: e.heldS,
      sightings: e.n,
      blocksReads: blocksReads(e.mode),
    })),
    worstHotLock: worstHot && {
      rel: worstHot.rel,
      mode: worstHot.mode,
      heldS: worstHot.heldS,
      sightings: worstHot.n,
    },
    worstAnyLock: worstAny && {
      rel: worstAny.rel,
      mode: worstAny.mode,
      heldS: worstAny.heldS,
      sightings: worstAny.n,
    },
    ungrantedWaits: waits.map((e) => ({
      app: e.app,
      rel: e.rel,
      mode: e.mode,
      seenS: e.heldS,
      sightings: e.n,
    })),
    probeWorst: worstProbe && {
      table: worstProbe.table,
      op: worstProbe.op,
      ms: worstProbe.ms,
      ts: worstProbe.ts,
    },
    probeErrors: pr
      .filter((r) => r.err)
      .map((r) => ({ table: r.table, op: r.op, err: r.err }))
      .slice(0, 5),
    probePerTable: perTable,
  });
}
// Locks seen outside any migration window (e.g. counts between files).
result.outsideWindows = episodes
  .filter((e) => e.granted && BLOCKING.has(e.mode) && !windows.some((w) => inWin(e.first, w)))
  .map((e) => ({ usr: e.usr, app: e.app, rel: e.rel, mode: e.mode, heldS: e.heldS }));
result.allProbe = probeStats(probe);
writeFileSync(join(E, 'analysis.json'), JSON.stringify(result, null, 2));

const f = (x) => (x == null ? '–' : String(x));
let md = `# T3 per-migration measurements (generated by bin/analyze.mjs)\n\n`;
md += `Idle baseline (probe only, before the first migration): ops ${result.idleBaseline.n}, p50 ${f(result.idleBaseline.p50)} ms, p99 ${f(result.idleBaseline.p99)} ms, max ${f(result.idleBaseline.max)} ms, errors ${result.idleBaseline.errors}.\n\n`;
md += `| Migration | exit | file apply s | runner s | worst blocking lock on a hot table (mode, held s) | worst blocking lock on any table | worst probe op (table/op, ms) | probe errors | ungranted waits seen |\n|---|---|---|---|---|---|---|---|---|\n`;
for (const m of result.migrations) {
  const wh = m.worstHotLock
    ? `${m.worstHotLock.rel} ${m.worstHotLock.mode} ${m.worstHotLock.heldS}`
    : 'none';
  const wa = m.worstAnyLock
    ? `${m.worstAnyLock.rel} ${m.worstAnyLock.mode} ${m.worstAnyLock.heldS}`
    : 'none';
  const wp = m.probeWorst ? `${m.probeWorst.table}/${m.probeWorst.op} ${m.probeWorst.ms}` : '–';
  const uw = m.ungrantedWaits.length
    ? m.ungrantedWaits
        .map((u) => `${u.app}→${u.rel} ${u.mode} ${u.seenS}s`)
        .slice(0, 3)
        .join('; ')
    : 'none';
  md += `| ${m.file} | ${m.exit} | ${f(m.applyS)} | ${f(m.runS)} | ${wh} | ${wa} | ${wp} | ${m.probeErrors.length} | ${uw} |\n`;
}
md += `\nAll probe ops: ${result.allProbe.n}, p99 ${f(result.allProbe.p99)} ms, max ${f(result.allProbe.max)} ms, errors ${result.allProbe.errors}.\n`;
md += `\nBlocking locks outside migration windows: ${result.outsideWindows.length}.\n`;
writeFileSync(join(E, 'analysis.md'), md);
console.log(md);
