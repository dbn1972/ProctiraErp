/**
 * Backup sink: runs the repository's tools/scripts/pg-backup.sh against the
 * throwaway stack (bootstrap superuser, which can bypass RLS as the script
 * requires) in three modes and inspects the artefacts:
 * 1. no recipient and no BACKUP_ALLOW_PLAINTEXT → must refuse and leave no dump (PRC-L383);
 * 2. BACKUP_ALLOW_PLAINTEXT=1 → plaintext dump, owner-only (umask 077), canaries readable
 *    (documented sandbox behaviour, recorded);
 * 3. an ephemeral age key (AITEST_AGE_DIR or PATH) as BACKUP_AGE_RECIPIENT, else an ephemeral
 *    GnuPG key as BACKUP_GPG_RECIPIENT → only the encrypted dump remains, no canary token is
 *    readable in it, and decrypting it brings the canaries back.
 * Every artefact, key and temporary GnuPG home is deleted afterwards.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { run, type StackContext } from '../../../foundation/index.js';
import { findCanaries, type Canary } from '../canary.js';
import { stripComments } from '../lifecycle.js';

export interface BackupModeResult {
  mode: 'refuse-plaintext' | 'plaintext-allowed' | 'encrypted';
  /** Encryption tool used by the encrypted mode. */
  tool?: 'age' | 'gpg' | 'none';
  exitCode: number;
  files: string[];
  /** Canary fields readable in the artefact as stored. */
  readable: string[];
  /** Canary fields after decrypting (gpg) or restoring to SQL (plaintext). */
  restored: string[];
  ownerOnly?: boolean;
  detail?: string;
}

function baseEnv(ctx: StackContext, dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    DATABASE_URL: ctx.db.bootstrapUrl(),
    BACKUP_DIR: dir,
  };
  return env;
}

async function sqlOf(dump: string): Promise<string> {
  const r = await run('pg_restore', ['--no-owner', '-f', '-', dump], { timeoutMs: 300_000 });
  return r.stdout;
}

/** PATH with AITEST_AGE_DIR (optional directory holding age and age-keygen) first. */
function toolPath(): string {
  const extra = process.env['AITEST_AGE_DIR'];
  return extra ? `${extra}:${process.env['PATH'] ?? ''}` : (process.env['PATH'] ?? '');
}

async function encryptedMode(
  ctx: StackContext,
  canaries: readonly Canary[],
  root: string,
  script: string,
): Promise<BackupModeResult> {
  const PATH = toolPath();
  const dir = join(root, 'encrypted');
  mkdirSync(dir);
  const finish = async (
    tool: 'age' | 'gpg',
    code: number,
    decrypt: (file: string, out: string) => Promise<boolean>,
  ): Promise<BackupModeResult> => {
    const files = readdirSync(dir);
    const enc = files.find((f) => /\.dump\.(age|gpg)$/.test(f));
    let readable: string[] = [];
    let restored: string[] = [];
    if (enc) {
      const file = join(dir, enc);
      readable = findCanaries(readFileSync(file).toString('latin1'), canaries);
      const out = join(root, 'decrypted.dump');
      if (await decrypt(file, out)) restored = findCanaries(await sqlOf(out), canaries);
    }
    return { mode: 'encrypted', tool, exitCode: code, files, readable, restored };
  };

  const keygen = await run('age-keygen', ['-o', join(root, 'age.key')], {
    env: { PATH },
    timeoutMs: 30_000,
  }).catch(() => ({ code: -1, stdout: '', stderr: '' }));
  const recipient = /age1[0-9a-z]+/.exec(`${keygen.stderr}\n${keygen.stdout}`)?.[0];
  if (keygen.code === 0 && recipient) {
    const r = await run('bash', [script], {
      env: { ...baseEnv(ctx, dir), PATH, BACKUP_AGE_RECIPIENT: recipient },
      timeoutMs: 300_000,
    });
    return finish('age', r.code, async (file, out) => {
      const d = await run('age', ['-d', '-i', join(root, 'age.key'), '-o', out, file], {
        env: { PATH },
        timeoutMs: 300_000,
      });
      return d.code === 0 && existsSync(out);
    });
  }

  const gnupg = join(root, 'gnupg');
  mkdirSync(gnupg, { mode: 0o700 });
  const genv = { PATH, HOME: process.env['HOME'], GNUPGHOME: gnupg };
  const gen = await run(
    'gpg',
    [
      '--batch',
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-gen-key',
      'aitest-t10@aitest.invalid',
      'default',
      'default',
      'never',
    ],
    { env: genv, timeoutMs: 120_000 },
  ).catch(() => ({ code: -1, stdout: '', stderr: 'gpg not found' }));
  if (gen.code !== 0) {
    return {
      mode: 'encrypted',
      tool: 'none',
      exitCode: -1,
      files: [],
      readable: [],
      restored: [],
      detail: `no usable age (set AITEST_AGE_DIR) or gpg with gpg-agent: ${gen.stderr.split('\n').filter(Boolean).at(-1) ?? ''}`,
    };
  }
  const r = await run('bash', [script], {
    env: { ...baseEnv(ctx, dir), ...genv, BACKUP_GPG_RECIPIENT: 'aitest-t10@aitest.invalid' },
    timeoutMs: 300_000,
  });
  const res = await finish('gpg', r.code, async (file, out) => {
    const d = await run('gpg', ['--batch', '--yes', '-o', out, '-d', file], {
      env: genv,
      timeoutMs: 300_000,
    });
    return d.code === 0 && existsSync(out);
  });
  await run('gpgconf', ['--kill', 'gpg-agent'], { env: genv, timeoutMs: 30_000 }).catch(
    () => undefined,
  );
  return res;
}

export async function runBackupSink(
  ctx: StackContext,
  canaries: readonly Canary[],
): Promise<BackupModeResult[]> {
  const root = mkdtempSync(join(tmpdir(), 'aitest-t10-backup-'));
  const script = join(ctx.state.repoRoot, 'tools/scripts/pg-backup.sh');
  const results: BackupModeResult[] = [];
  try {
    // 1. Default: refuse.
    const d1 = join(root, 'refuse');
    mkdirSync(d1);
    const r1 = await run('bash', [script], { env: baseEnv(ctx, d1), timeoutMs: 300_000 });
    results.push({
      mode: 'refuse-plaintext',
      exitCode: r1.code,
      files: readdirSync(d1),
      readable: [],
      restored: [],
      detail: r1.stderr
        .split('\n')
        .filter((l) => l.startsWith('ERROR'))
        .join(' ')
        .slice(0, 300),
    });

    // 2. Plaintext allowed (sandbox / drill).
    const d2 = join(root, 'plain');
    mkdirSync(d2);
    const r2 = await run('bash', [script], {
      env: { ...baseEnv(ctx, d2), BACKUP_ALLOW_PLAINTEXT: '1' },
      timeoutMs: 300_000,
    });
    const f2 = readdirSync(d2);
    const dump2 = f2.find((f) => f.endsWith('.dump'));
    const p2 = dump2 ? join(d2, dump2) : '';
    results.push({
      mode: 'plaintext-allowed',
      exitCode: r2.code,
      files: f2,
      readable: p2 ? findCanaries(readFileSync(p2).toString('latin1'), canaries) : [],
      restored: p2 ? findCanaries(await sqlOf(p2), canaries) : [],
      ...(p2 ? { ownerOnly: (statSync(p2).mode & 0o077) === 0 } : {}),
    });

    // 3. Encrypted at rest: age when available (PATH or AITEST_AGE_DIR), else GnuPG.
    results.push(await encryptedMode(ctx, canaries, root, script));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return results;
}

/** The restore scripts whose code must re-apply erasures (docs alone do not count). */
export const RESTORE_SCRIPTS = ['tools/scripts/pg-restore.sh', 'tools/scripts/restore-drill.sh'];

/**
 * True when restore-script code (comments removed) re-applies erasures: it
 * reads privacy_erasure_requests in SQL, or runs a re-apply/replay-erasure
 * command. A runbook sentence or a comment cannot satisfy it.
 */
export function scriptReappliesErasure(text: string, file: string): boolean {
  return /\bFROM\s+"?privacy_erasure_requests\b|(?:re-?apply|replay)[-_]erasures?\b/i.test(
    stripComments(text, file),
  );
}

/**
 * Restore path vs erasure: a backup taken before an erasure brings the erased
 * subject back on restore unless the restore procedure re-applies completed
 * erasures. Returns the restore scripts whose code does so.
 */
export function restoreReappliesErasure(repoRoot: string): {
  checked: string[];
  mentions: string[];
} {
  const mentions: string[] = [];
  const checked: string[] = [];
  for (const f of RESTORE_SCRIPTS) {
    const p = join(repoRoot, f);
    if (!existsSync(p)) continue;
    checked.push(f);
    if (scriptReappliesErasure(readFileSync(p, 'utf8'), f)) mentions.push(f);
  }
  return { checked, mentions };
}
