/**
 * RTO / RPO arithmetic and the documented targets (pure).
 *
 * Targets: docs/BACKUP_RESTORE.md section 2. The single-node (Docker Compose)
 * row and the default Helm chart row are what the shipped scripts implement
 * (daily logical pg_dump); the Kubernetes target architecture and managed
 * cloud rows need WAL archiving / PITR that the repo does not ship, so the
 * drill reports them for context only. docs/DEPLOYMENT_TOPOLOGY.md names the
 * topology (in-process gateway -> Postgres / Redis / S3, etl-worker) the drill
 * restores, and gives no numeric target of its own.
 */

export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

export interface RecoveryTarget {
  mode: string;
  rpoMs: number | null;
  rtoMs: number | null;
  /** True when the default scripts/chart implement this posture. */
  implemented: boolean;
  source: string;
}

export const DOCUMENTED_TARGETS: readonly RecoveryTarget[] = [
  {
    mode: 'Single-node Docker Compose (default executable posture)',
    rpoMs: 24 * HOUR_MS,
    rtoMs: 4 * HOUR_MS,
    implemented: true,
    source: 'docs/BACKUP_RESTORE.md §2.1',
  },
  {
    mode: 'Kubernetes default Helm chart',
    rpoMs: 24 * HOUR_MS,
    rtoMs: null,
    implemented: true,
    source: 'docs/BACKUP_RESTORE.md §2.2 (RTO operator-dependent)',
  },
  {
    mode: 'Kubernetes target architecture (WAL + HA, not in default chart)',
    rpoMs: 1 * HOUR_MS,
    rtoMs: 30 * MINUTE_MS,
    implemented: false,
    source: 'docs/BACKUP_RESTORE.md §2.2.1',
  },
  {
    mode: 'Managed cloud PITR (provider-owned)',
    rpoMs: 5 * MINUTE_MS,
    rtoMs: 15 * MINUTE_MS,
    implemented: false,
    source: 'docs/BACKUP_RESTORE.md §2.3',
  },
];

/** The target the drill asserts: the shipped default posture. */
export const ASSERTED_TARGET = DOCUMENTED_TARGETS[0]!;

export interface RestoreTimeline {
  /** pg_dump started (its snapshot point). */
  backupStartedAt: number;
  backupFinishedAt: number;
  /** Newest write acknowledged before the disaster. */
  lastAckBeforeLossAt: number;
  /** Postgres and its volume destroyed. */
  lossAt: number;
  /** pg-restore.sh (and the documented post-restore steps) finished. */
  restoredAt: number;
  /** Every gateway /health/ready 200, data verified and a new write accepted. */
  serviceRecoveredAt: number;
  /** Ack time of the newest marker that the restored database still holds (null: none). */
  newestRestoredAckAt: number | null;
}

export interface RecoveryMeasure {
  rtoMs: number;
  restoreMs: number;
  /** Writes acknowledged before the loss that the restore cannot bring back. */
  rpoMs: number;
  backupMs: number;
}

/**
 * RTO = loss -> service recovered (restore + verification + first write).
 * RPO = the window of acknowledged writes lost: newest ack before the loss
 * minus the newest ack the restore still holds (or the backup snapshot point
 * when no marker was restored).
 */
export function measureRecovery(t: RestoreTimeline): RecoveryMeasure {
  for (const [k, v] of Object.entries(t)) {
    if (v !== null && !Number.isFinite(v)) throw new Error(`timeline ${k} is not a number`);
  }
  if (t.serviceRecoveredAt < t.lossAt) throw new Error('recovered before the loss');
  if (t.restoredAt < t.lossAt) throw new Error('restored before the loss');
  const restoredPoint = t.newestRestoredAckAt ?? t.backupStartedAt;
  return {
    rtoMs: t.serviceRecoveredAt - t.lossAt,
    restoreMs: t.restoredAt - t.lossAt,
    rpoMs: Math.max(0, t.lastAckBeforeLossAt - restoredPoint),
    backupMs: t.backupFinishedAt - t.backupStartedAt,
  };
}

export interface TargetComparison {
  mode: string;
  source: string;
  implemented: boolean;
  rpo: { targetMs: number | null; measuredMs: number; met: boolean | null };
  rto: { targetMs: number | null; measuredMs: number; met: boolean | null };
}

export function compareToTargets(
  m: RecoveryMeasure,
  targets: readonly RecoveryTarget[] = DOCUMENTED_TARGETS,
): TargetComparison[] {
  return targets.map((t) => ({
    mode: t.mode,
    source: t.source,
    implemented: t.implemented,
    rpo: {
      targetMs: t.rpoMs,
      measuredMs: m.rpoMs,
      met: t.rpoMs === null ? null : m.rpoMs <= t.rpoMs,
    },
    rto: {
      targetMs: t.rtoMs,
      measuredMs: m.rtoMs,
      met: t.rtoMs === null ? null : m.rtoMs <= t.rtoMs,
    },
  }));
}

/** 1 h 2 min 3 s / 4.5 s / 120 ms. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < MINUTE_MS) return `${(ms / 1000).toFixed(1)} s`;
  const h = Math.floor(ms / HOUR_MS);
  const m = Math.floor((ms % HOUR_MS) / MINUTE_MS);
  const s = Math.round((ms % MINUTE_MS) / 1000);
  return h > 0 ? `${h} h ${m} min` : `${m} min ${s} s`;
}

/** Markdown table: measured next to every documented target. */
export function renderTargetsTable(m: RecoveryMeasure, rows = compareToTargets(m)): string {
  const met = (x: boolean | null) => (x === null ? 'no target' : x ? 'met' : 'MISSED');
  return [
    '| Deployment mode (source) | Shipped by default | RPO target | RPO measured | RPO | RTO target | RTO measured | RTO |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.mode} (${r.source}) | ${r.implemented ? 'yes' : 'no'} | ${formatDuration(r.rpo.targetMs)} | ${formatDuration(r.rpo.measuredMs)} | ${met(r.rpo.met)} | ${formatDuration(r.rto.targetMs)} | ${formatDuration(r.rto.measuredMs)} | ${met(r.rto.met)} |`,
    ),
  ].join('\n');
}
