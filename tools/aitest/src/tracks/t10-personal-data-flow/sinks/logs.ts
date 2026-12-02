/**
 * Log sink: the host services' logs of the stack (gateway, workers) are
 * searched for this run's canary tokens and for secrets (bearer JWTs, raw
 * JWTs, password-like fields, credentialed URLs). Reports line numbers and
 * kinds, never the logged values.
 */
import { existsSync, readFileSync } from 'node:fs';

import type { StackContext } from '../../../foundation/index.js';
import type { Canary } from '../canary.js';

import { scanText, secretFindings, type SecretKind } from './scan.js';

export interface LogScan {
  service: string;
  bytes: number;
  fields: string[];
  canaryLines: number[];
  secrets: Partial<Record<SecretKind, number[]>>;
}

export function scanServiceLogs(ctx: StackContext, canaries: readonly Canary[]): LogScan[] {
  const out: LogScan[] = [];
  for (const [service, rec] of Object.entries(ctx.state.services)) {
    if (!rec?.log || !existsSync(rec.log)) continue;
    const text = readFileSync(rec.log, 'utf8');
    const s = scanText(text, canaries);
    const secrets: Partial<Record<SecretKind, number[]>> = {};
    for (const h of secretFindings(text)) (secrets[h.kind] ??= []).push(h.line);
    out.push({
      service,
      bytes: text.length,
      fields: s.fields,
      canaryLines: s.lines.slice(0, 20),
      secrets,
    });
  }
  return out;
}

/**
 * The first canary lines of a service log for the finding evidence, with
 * every token replaced by `<canary:field>` (the values are synthetic anyway)
 * and ANSI colour codes removed.
 */
export function logContext(
  ctx: StackContext,
  service: string,
  lines: number[],
  canaries: readonly Canary[],
): string[] {
  const rec = ctx.state.services[service as keyof typeof ctx.state.services];
  if (!rec?.log || !existsSync(rec.log)) return [];
  const all = readFileSync(rec.log, 'utf8').split('\n');
  const byToken = new Map(canaries.map((c) => [c.token, c.field]));
  return lines.slice(0, 5).map((n) => {
    const line = (all[n - 1] ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;]*m/g, '')
      .replace(
        /AITCANARY-[A-Z0-9]+-[A-Z0-9]+/gi,
        (t) => `<canary:${byToken.get(t.toUpperCase()) ?? '?'}>`,
      )
      .trim();
    return `line ${n}: ${line.slice(0, 220)}`;
  });
}
