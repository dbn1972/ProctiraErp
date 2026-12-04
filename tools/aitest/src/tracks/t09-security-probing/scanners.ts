/**
 * t09 scanners (node suite, profile none): secret scanning (gitleaks) and the
 * dependency CVE audit (pnpm audit, via the repo's audit-gate policy).
 *
 * Run by `aitest run t09-security-scanners`, which sets AITEST_OUT_DIR. No
 * stack is needed. Secrets are reported by file and rule only — never the
 * value (CONVENTIONS / plan §6).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { FindingsWriter, repoRootFromHere, ResultsRecorder } from '../../foundation/index.js';

import { gitleaksVerdict, type GitleaksOutcome } from './gitleaks-verdict.js';

const GITLEAKS_IMAGE = 'zricethezav/gitleaks:v8.21.2';

/**
 * Copy the files git would commit (tracked plus untracked, not ignored) into a
 * temp dir, so gitignored build output (`dist/`, `.next/`) and `node_modules`
 * are not scanned as "committed" secrets.
 */
function snapshotTree(repoRoot: string, into: string): string | null {
  const ls = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ls.status !== 0) return `git ls-files failed (exit ${String(ls.status)})`;
  // A tracked file deleted in the working tree is still listed; skip it.
  const files = ls.stdout.split('\0').filter((f) => f && existsSync(join(repoRoot, f)));
  const list = join(into, 'files.lst');
  writeFileSync(list, files.join('\0'));
  const tree = join(into, 'tree');
  mkdirSync(tree);
  const tarFile = join(into, 'tree.tar');
  const pack = spawnSync('tar', ['-cf', tarFile, '--null', '-T', list], { cwd: repoRoot });
  if (pack.status !== 0) return `tar pack failed (exit ${String(pack.status)})`;
  const unpack = spawnSync('tar', ['-xf', tarFile, '-C', tree]);
  if (unpack.status !== 0) return `tar unpack failed (exit ${String(unpack.status)})`;
  return null;
}

function runGitleaks(repoRoot: string): GitleaksOutcome {
  const work = mkdtempSync(join(tmpdir(), 'aitt09-gitleaks-src-'));
  try {
    const err = snapshotTree(repoRoot, work);
    if (err) return { findings: [], ran: true, failed: true, note: err };
    return runGitleaksOn(join(work, 'tree'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function runGitleaksOn(source: string): GitleaksOutcome {
  const reportDir = mkdtempSync(join(tmpdir(), 'aitt09-gitleaks-'));
  try {
    return gitleaksVerdict(...runGitleaksContainer(source, reportDir));
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

/** Runs the gitleaks container; returns its outcome and the report text (if any). */
function runGitleaksContainer(
  source: string,
  reportDir: string,
): [{ error?: string; status: number | null }, string | undefined] {
  const report = join(reportDir, 'report.json');
  // Run as the calling user so the report is ours to read and remove.
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const gid = typeof process.getgid === 'function' ? process.getgid() : undefined;
  const args = [
    'run',
    '--rm',
    ...(uid !== undefined && gid !== undefined ? ['--user', `${uid}:${gid}`] : []),
    '-v',
    `${source}:/repo:ro`,
    '-v',
    `${reportDir}:/out`,
    GITLEAKS_IMAGE,
    'detect',
    '--no-git',
    '--source',
    '/repo',
    '--report-format',
    'json',
    '--report-path',
    '/out/report.json',
    '--redact',
  ];
  if (existsSync(join(source, '.gitleaks.toml'))) {
    args.push('--config', '/repo/.gitleaks.toml');
  }
  const res = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = existsSync(report) ? readFileSync(report, 'utf8') : undefined;
  return [{ ...(res.error ? { error: res.error.message } : {}), status: res.status }, text];
}

interface AuditRecord {
  ghsa?: string;
  module?: string;
  severity?: string;
  title?: string;
}

async function runAudit(repoRoot: string): Promise<{
  blocking: AuditRecord[];
  waived: AuditRecord[];
  belowThreshold: AuditRecord[];
  ran: boolean;
  note: string;
}> {
  const res = spawnSync('pnpm', ['audit', '--prod', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = (res.stdout ?? '').trim();
  if (!stdout) {
    return {
      blocking: [],
      waived: [],
      belowThreshold: [],
      ran: false,
      note: `no audit output (exit ${String(res.status)})`,
    };
  }
  let auditJson: unknown;
  try {
    auditJson = JSON.parse(stdout);
  } catch {
    // pnpm may emit NDJSON; take the last JSON object line.
    const lines = stdout.split('\n').filter(Boolean);
    try {
      auditJson = JSON.parse(lines[lines.length - 1] ?? '{}');
    } catch (e) {
      return {
        blocking: [],
        waived: [],
        belowThreshold: [],
        ran: false,
        note: `audit parse error: ${(e as Error).message}`,
      };
    }
  }
  const gate = (await import(
    pathToFileURL(join(repoRoot, 'tools/scripts/audit-gate.mjs')).href
  )) as {
    loadAllowlist: (p: string, now?: Date) => { active: Map<string, unknown>; expired: unknown[] };
    evaluate: (
      j: unknown,
      allow: { active: Map<string, unknown> },
      level: string,
    ) => { blocking: AuditRecord[]; waived: AuditRecord[]; belowThreshold: AuditRecord[] };
  };
  const allowlistPath = join(repoRoot, 'tools/supply-chain/audit-allowlist.json');
  const allowlist = existsSync(allowlistPath)
    ? gate.loadAllowlist(allowlistPath)
    : { active: new Map<string, unknown>(), expired: [] };
  const result = gate.evaluate(auditJson, allowlist, 'high');
  return { ...result, ran: true, note: `exit ${String(res.status)}` };
}

async function main(): Promise<void> {
  const repoRoot = repoRootFromHere();
  const outDir =
    process.env['AITEST_OUT_DIR'] ?? join(repoRoot, 'tools/aitest/out/t09-security-scanners');
  const recorder = new ResultsRecorder(outDir, 't09-security-probing', {
    trackDir: join(repoRoot, 'tools/aitest/src/tracks/t09-security-probing'),
  });
  const findings = new FindingsWriter(outDir, '09');

  // --- gitleaks ---
  const gl = runGitleaks(repoRoot);
  if (!gl.ran) {
    recorder.record('sec:scan:gitleaks', 'skip', { reason: gl.note });
  } else if (gl.failed) {
    recorder.record('sec:scan:gitleaks', false, {
      detail: `scan gave no usable report: ${gl.note}`,
    });
  } else {
    recorder.record('sec:scan:gitleaks', gl.findings.length === 0, {
      detail: `${gl.findings.length} potential secret(s) (${gl.note})`,
    });
    for (const f of gl.findings) {
      findings.add({
        severity: 'high',
        category: 'security',
        module: 'repo',
        title: `Potential committed secret (${f.RuleID ?? 'unknown rule'})`,
        // File and rule only; the value is redacted and never recorded.
        evidence: `${f.File ?? '?'}:${f.StartLine ?? '?'} rule=${f.RuleID ?? '?'}`,
        expected: 'no secrets committed to the tree',
        actual: `gitleaks matched rule ${f.RuleID ?? '?'}`,
        patch: '',
        prc_match: '',
      });
    }
  }

  // --- pnpm audit (CVE) ---
  const audit = await runAudit(repoRoot);
  if (!audit.ran) {
    recorder.record('sec:scan:cve-audit', 'skip', { reason: audit.note });
  } else {
    recorder.record('sec:scan:cve-audit', audit.blocking.length === 0, {
      detail: `${audit.blocking.length} blocking, ${audit.waived.length} waived, ${audit.belowThreshold.length} below threshold (${audit.note})`,
    });
    for (const a of audit.blocking) {
      findings.add({
        severity: a.severity === 'critical' ? 'critical' : 'high',
        category: 'security',
        module: a.module ?? 'deps',
        title: `CVE in runtime dependency: ${a.module ?? '?'} (${a.ghsa ?? '?'})`,
        evidence: `${a.ghsa ?? '?'} severity=${a.severity ?? '?'}: ${a.title ?? ''}`,
        expected: 'no un-waived high/critical advisories in production dependencies',
        actual: `${a.severity ?? '?'} advisory ${a.ghsa ?? '?'}`,
        patch: '',
        prc_match: '',
      });
    }
  }

  recorder.write();
  findings.write();
  process.stderr.write(
    `[t09-scanners] gitleaks=${gl.findings.length} cve-blocking=${audit.blocking.length} out=${outDir}\n`,
  );
}

await main();
