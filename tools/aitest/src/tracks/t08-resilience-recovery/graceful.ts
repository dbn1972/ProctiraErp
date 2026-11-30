/**
 * "Graceful error" rules for responses observed while a dependency is down
 * or degraded (pure). A graceful failure is a JSON error body that names no
 * internals: no stack frame, no source path, no driver error text, no
 * connection string or internal host:port (the gateway's own rule for health
 * bodies, PRC-M024, applied to every route). A request that never answers
 * within the client timeout is a hang, not a graceful failure.
 */
import type { LedgerEntry } from './ledger.js';

/** Patterns that show internals leaking into a client-facing body. */
export const LEAK_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['stack frame', /\n\s+at\s+\S+.*\(|\bat\s+(async\s+)?[\w.<>]+\s+\(\/|\bat\s+\/[\w/.-]+:\d+:\d+/],
  ['source path', /\/(home|app|usr|opt|src|workspace)\/[\w./-]+\.(ts|js|mjs|cjs)\b/],
  ['node_modules path', /node_modules\//],
  ['driver error code', /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENOTFOUND)\b/],
  ['internal host:port', /\b(127\.0\.0\.1|localhost|0\.0\.0\.0):\d{2,5}\b/],
  ['connection string', /\b(postgres(ql)?|redis|amqps?|kafka):\/\//i],
  [
    'ORM or driver message',
    /Can't reach database server|PrismaClient\w*Error|prisma\.\w+\.\w+\(|Connection terminated unexpectedly|terminating connection due to administrator command|Stream isn't writeable|Connection is closed\./,
  ],
];

export interface GracefulCheck {
  ok: boolean;
  why?: string;
}

/** Rules for one HTTP response with a status (status 0 is classified by isHang). */
export interface GracefulOptions {
  /**
   * The gateway runs with NODE_ENV=development (aitest e2e parity), where its
   * error handler deliberately keeps a plain 500's `message` for debugging
   * (apps/api-gateway/src/plugins/error-handler.ts, includeStackTrace in
   * development); production replaces it with a fixed text. With this set,
   * the `message` of an INTERNAL_ERROR body is not scanned; everything else is.
   */
  devInternalMessages?: boolean;
}

/** Body text to scan: without the dev-only INTERNAL_ERROR message when allowed. */
export function scannableBody(body: string, o: GracefulOptions = {}): string {
  if (!o.devInternalMessages) return body;
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    if (j && typeof j === 'object' && j['code'] === 'INTERNAL_ERROR' && 'message' in j) {
      const { message: _dev, ...rest } = j;
      return JSON.stringify(rest);
    }
  } catch {
    // not JSON: scan as is
  }
  return body;
}

export function gracefulResponse(
  r: {
    status: number;
    contentType?: string;
    body?: string;
  },
  o: GracefulOptions = {},
): GracefulCheck {
  if (r.status < 400) return { ok: true };
  const body = r.body ?? '';
  const scanned = scannableBody(body, o);
  for (const [name, re] of LEAK_PATTERNS) {
    if (re.test(scanned)) return { ok: false, why: `${r.status} body leaks ${name}` };
  }
  if (r.status >= 500) {
    const ct = (r.contentType ?? '').toLowerCase();
    if (!ct.includes('json'))
      return { ok: false, why: `${r.status} without a JSON body (${ct || 'no content-type'})` };
    try {
      JSON.parse(body);
    } catch {
      return { ok: false, why: `${r.status} body is not valid JSON` };
    }
  }
  return { ok: true };
}

/** A request that got no answer before the client gave up. */
export const isHang = (e: Pick<LedgerEntry, 'status' | 'error'>): boolean =>
  e.status === 0 && e.error === 'timeout';

export interface GracefulSummary {
  checked: number;
  hangs: number;
  bad: Array<{ marker: string; gateway: number; why: string }>;
}

/**
 * Applies the rules to every entry sent to a gateway that was meant to stay
 * up (`liveGateways`); refused connections to a killed instance are expected.
 */
export function gracefulSummary(
  entries: readonly LedgerEntry[],
  liveGateways: ReadonlySet<number>,
  o: GracefulOptions = {},
): GracefulSummary {
  const out: GracefulSummary = { checked: 0, hangs: 0, bad: [] };
  for (const e of entries) {
    if (!liveGateways.has(e.gateway)) continue;
    out.checked++;
    if (isHang(e)) {
      out.hangs++;
      out.bad.push({ marker: e.marker, gateway: e.gateway, why: `no answer within ${e.ms} ms` });
      continue;
    }
    if (e.status === 0) {
      out.bad.push({
        marker: e.marker,
        gateway: e.gateway,
        why: `connection ${e.error ?? 'error'} on a gateway that should be serving`,
      });
      continue;
    }
    const g = gracefulResponse(
      {
        status: e.status,
        ...(e.contentType !== undefined ? { contentType: e.contentType } : {}),
        ...(e.bodySnippet !== undefined ? { body: e.bodySnippet } : {}),
      },
      o,
    );
    if (!g.ok) out.bad.push({ marker: e.marker, gateway: e.gateway, why: g.why ?? 'not graceful' });
  }
  return out;
}
