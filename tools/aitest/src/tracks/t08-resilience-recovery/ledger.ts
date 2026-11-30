/**
 * Marker ledger: every write the load generator sends carries a unique marker
 * (also its Idempotency-Key). Data loss is "acknowledged (2xx) marker missing
 * from the database after recovery"; a duplicate is a marker stored twice.
 * Pure: the live suite feeds it the request log and the per-marker row counts.
 */

export type Phase = 'pre' | 'fault' | 'recovery' | 'replay';

/** Transport outcome when no HTTP status came back (status 0). */
export type NetError = 'timeout' | 'refused' | 'reset' | 'other';

export interface LedgerEntry {
  marker: string;
  kind: string;
  /** 0-based gateway index the request went to. */
  gateway: number;
  phase: Phase;
  /** HTTP status, 0 when the request never got one. */
  status: number;
  error?: NetError;
  startedAt: number;
  ms: number;
  requestId?: string;
  /** First bytes of a non-2xx body (for graceful-error evidence). */
  bodySnippet?: string;
  contentType?: string;
}

export const isAck = (e: Pick<LedgerEntry, 'status'>): boolean => e.status >= 200 && e.status < 300;

export interface LedgerVerdict {
  writes: number;
  acked: number;
  /** Acked markers with no row: data loss. */
  lostAcked: string[];
  /** Markers stored more than once. */
  duplicates: Array<{ marker: string; rows: number }>;
  /** Not acked, but the row exists (committed before the error reached the client). */
  committedUnacked: string[];
  /** Not acked and not stored: what a client retry must cover. */
  unackedMissing: string[];
}

/**
 * Compares the request log with the rows found per marker. A marker written
 * more than once (replays) counts once: it is acked when any attempt was 2xx.
 */
export function ledgerVerdict(
  entries: readonly LedgerEntry[],
  rowsByMarker: ReadonlyMap<string, number>,
): LedgerVerdict {
  const byMarker = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    const list = byMarker.get(e.marker) ?? [];
    list.push(e);
    byMarker.set(e.marker, list);
  }
  const out: LedgerVerdict = {
    writes: byMarker.size,
    acked: 0,
    lostAcked: [],
    duplicates: [],
    committedUnacked: [],
    unackedMissing: [],
  };
  for (const [marker, list] of byMarker) {
    const rows = rowsByMarker.get(marker) ?? 0;
    const acked = list.some(isAck);
    if (acked) out.acked++;
    if (rows > 1) out.duplicates.push({ marker, rows });
    if (acked && rows === 0) out.lostAcked.push(marker);
    if (!acked && rows > 0) out.committedUnacked.push(marker);
    if (!acked && rows === 0) out.unackedMissing.push(marker);
  }
  return out;
}

/** Markers whose every attempt failed (the replay set after recovery). */
export function unackedMarkers(entries: readonly LedgerEntry[]): LedgerEntry[] {
  const acked = new Set(entries.filter(isAck).map((e) => e.marker));
  const firstByMarker = new Map<string, LedgerEntry>();
  for (const e of entries) {
    if (!acked.has(e.marker) && !firstByMarker.has(e.marker)) firstByMarker.set(e.marker, e);
  }
  return [...firstByMarker.values()];
}

/**
 * Requests refused as unauthenticated/forbidden (401/403) although their token
 * was valid: every load write uses a fresh token of a role allowed to write,
 * so such an answer during a fault misreports a dependency outage as an auth
 * failure (clients then drop the session instead of retrying).
 */
export function authMisreports(entries: readonly LedgerEntry[]): LedgerEntry[] {
  return entries.filter((e) => e.status === 401 || e.status === 403);
}

/**
 * Requests answered with a 4xx ("not done, do not retry as is") whose write
 * was nevertheless committed: the client is told the action failed when it
 * succeeded. 5xx, timeouts and resets are ambiguous by contract (retry with
 * the same key) and are not counted.
 */
export function falseFailures(
  entries: readonly LedgerEntry[],
  rowsByMarker: ReadonlyMap<string, number>,
): LedgerEntry[] {
  const acked = new Set(entries.filter(isAck).map((e) => e.marker));
  return entries.filter(
    (e) =>
      e.status >= 400 &&
      e.status < 500 &&
      !acked.has(e.marker) &&
      (rowsByMarker.get(e.marker) ?? 0) > 0,
  );
}

/** One example entry per (kind, status), for evidence. */
export function sampleEntries(entries: readonly LedgerEntry[], max = 12): LedgerEntry[] {
  const seen = new Set<string>();
  const out: LedgerEntry[] = [];
  for (const e of entries) {
    if (isAck(e)) continue;
    const k = `${e.kind}:${e.status}:${e.error ?? ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...e, ...(e.bodySnippet ? { bodySnippet: e.bodySnippet.slice(0, 400) } : {}) });
    if (out.length >= max) break;
  }
  return out;
}

/** Status multiset like `201x40 503x12 0(refused)x3`, sorted by count. */
export function statusHistogram(entries: readonly Pick<LedgerEntry, 'status' | 'error'>[]): string {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const k = e.status === 0 ? `0(${e.error ?? 'other'})` : String(e.status);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k}x${n}`)
    .join(' ');
}
