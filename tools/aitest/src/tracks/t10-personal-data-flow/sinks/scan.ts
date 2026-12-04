/**
 * Text scanning shared by the t10 sinks: canary tokens per line, and secret
 * patterns (bearer JWTs, raw JWTs, password-like JSON fields, credentialed
 * connection URLs). Results carry line numbers and kinds only, never values.
 */
import { inflateRawSync, inflateSync } from 'node:zlib';

import { findCanaries, type Canary } from '../canary.js';

export interface TextScan {
  /** Canary fields found anywhere in the text. */
  fields: string[];
  /** 1-based line numbers holding at least one canary. */
  lines: number[];
}

export function scanText(text: string, canaries: readonly Canary[]): TextScan {
  const fields = new Set<string>();
  const lines: number[] = [];
  if (!text.toUpperCase().includes('AITCANARY')) return { fields: [], lines: [] };
  text.split('\n').forEach((line, i) => {
    const hit = findCanaries(line, canaries);
    if (hit.length > 0) {
      lines.push(i + 1);
      for (const f of hit) fields.add(f);
    }
  });
  return { fields: [...fields].sort(), lines };
}

/**
 * Searchable text of a downloaded export: PDF FlateDecode streams are
 * inflated, XLSX/ZIP entries are unpacked (stored or deflated), anything else
 * is read as UTF-8. Undecodable parts are kept as latin1 so literal tokens
 * still match.
 */
export function exportText(buf: Buffer): string {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    const raw = buf.toString('latin1');
    const parts = [raw];
    const re = /stream\r?\n/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const start = m.index + m[0].length;
      const end = raw.indexOf('endstream', start);
      if (end < 0) break;
      try {
        parts.push(inflateSync(buf.subarray(start, end)).toString('latin1'));
      } catch {
        // not a deflated stream
      }
    }
    return parts.join('\n');
  }
  if (buf.readUInt32LE(0) === 0x04034b50) {
    const parts: string[] = [];
    let off = 0;
    while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
      const method = buf.readUInt16LE(off + 8);
      const size = buf.readUInt32LE(off + 18);
      const nameLen = buf.readUInt16LE(off + 26);
      const extraLen = buf.readUInt16LE(off + 28);
      const dataStart = off + 30 + nameLen + extraLen;
      const data = buf.subarray(dataStart, dataStart + size);
      try {
        parts.push((method === 8 ? inflateRawSync(data) : data).toString('utf8'));
      } catch {
        parts.push(data.toString('latin1'));
      }
      if (size === 0) break; // data descriptor entries: stop rather than guess
      off = dataStart + size;
    }
    return parts.join('\n');
  }
  return buf.toString('utf8');
}

export type SecretKind = 'bearer-jwt' | 'raw-jwt' | 'password-field' | 'credential-url';

export interface SecretHit {
  kind: SecretKind;
  line: number;
}

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}/;
const BEARER_JWT = new RegExp(`Bearer\\s+${JWT.source}`);
const SECRET_KEYS =
  '(password|passwd|newPassword|currentPassword|client_secret|clientSecret|apiKey|api_key|accessToken|refreshToken|access_token|refresh_token|otp|pin)';
const PASSWORD_FIELD = new RegExp(
  `"${SECRET_KEYS}"\\s*:\\s*"(?!\\[Redacted\\]|\\[REDACTED\\]|\\*+")[^"]+"`,
);
const CREDENTIAL_URL = /\b(postgres(?:ql)?|amqps?|redis|mongodb):\/\/[^:\s/@"]+:[^@\s"]+@/;

export function secretFindings(text: string): SecretHit[] {
  const out: SecretHit[] = [];
  text.split('\n').forEach((line, i) => {
    const n = i + 1;
    if (BEARER_JWT.test(line)) out.push({ kind: 'bearer-jwt', line: n });
    else if (JWT.test(line)) out.push({ kind: 'raw-jwt', line: n });
    if (PASSWORD_FIELD.test(line)) out.push({ kind: 'password-field', line: n });
    if (CREDENTIAL_URL.test(line)) out.push({ kind: 'credential-url', line: n });
  });
  return out;
}
