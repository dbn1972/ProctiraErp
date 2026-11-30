import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { repoRootFromHere } from '../../foundation/index.js';

import {
  ASSERTED_TARGET,
  compareToTargets,
  DOCUMENTED_TARGETS,
  formatDuration,
  HOUR_MS,
  measureRecovery,
  MINUTE_MS,
  renderTargetsTable,
  type RestoreTimeline,
} from './rto.js';

const T0 = 1_700_000_000_000;
const timeline = (o: Partial<RestoreTimeline> = {}): RestoreTimeline => ({
  backupStartedAt: T0,
  backupFinishedAt: T0 + 4_000,
  lastAckBeforeLossAt: T0 + 30_000,
  lossAt: T0 + 31_000,
  restoredAt: T0 + 91_000,
  serviceRecoveredAt: T0 + 121_000,
  newestRestoredAckAt: T0 - 2_000,
  ...o,
});

describe('measureRecovery', () => {
  it('RTO is loss -> service recovered; RPO is the acknowledged window the restore lost', () => {
    const m = measureRecovery(timeline());
    expect(m.rtoMs).toBe(90_000);
    expect(m.restoreMs).toBe(60_000);
    expect(m.rpoMs).toBe(32_000);
    expect(m.backupMs).toBe(4_000);
  });

  it('falls back to the backup start when no marker survived', () => {
    expect(measureRecovery(timeline({ newestRestoredAckAt: null })).rpoMs).toBe(30_000);
  });

  it('RPO is never negative and impossible timelines throw', () => {
    expect(measureRecovery(timeline({ newestRestoredAckAt: T0 + 40_000 })).rpoMs).toBe(0);
    expect(() => measureRecovery(timeline({ serviceRecoveredAt: T0 }))).toThrow(/before the loss/);
    expect(() => measureRecovery(timeline({ restoredAt: Number.NaN }))).toThrow(/not a number/);
  });
});

describe('documented targets', () => {
  it('asserts the shipped compose posture: RPO 24 h, RTO 4 h', () => {
    expect(ASSERTED_TARGET.rpoMs).toBe(24 * HOUR_MS);
    expect(ASSERTED_TARGET.rtoMs).toBe(4 * HOUR_MS);
    expect(ASSERTED_TARGET.implemented).toBe(true);
  });

  it('matches docs/BACKUP_RESTORE.md §2 (drift guard)', () => {
    const doc = readFileSync(join(repoRootFromHere(), 'docs/BACKUP_RESTORE.md'), 'utf8');
    const section = (from: string, to: string) => doc.slice(doc.indexOf(from), doc.indexOf(to));
    const compose = section('### 2.1', '### 2.2');
    expect(compose).toMatch(/\*\*RPO\*\*[^|]*\|\s*≤ 24 hours/);
    expect(compose).toMatch(/\*\*RTO\*\*[^|]*\|\s*≤ 4 hours/);
    const k8sTarget = section('#### 2.2.1', '### 2.3');
    expect(k8sTarget).toMatch(/\*\*RPO\*\*[^|]*\|\s*≤ 1 hour/);
    expect(k8sTarget).toMatch(/\*\*RTO\*\*[^|]*\|\s*≤ 30 minutes/);
    const managed = section('### 2.3', '## 3.');
    expect(managed).toMatch(/\*\*RPO\*\*[^|]*\|\s*≤ 5 minutes/);
    expect(managed).toMatch(/\*\*RTO\*\*[^|]*\|\s*≤ 15 minutes/);
    expect(DOCUMENTED_TARGETS.find((t) => t.source.includes('2.2.1'))?.rtoMs).toBe(30 * MINUTE_MS);
  });

  it('compares one measurement with every target; a null target is not judged', () => {
    const m = measureRecovery(timeline());
    const rows = compareToTargets(m);
    expect(rows).toHaveLength(DOCUMENTED_TARGETS.length);
    expect(rows[0]!.rto.met).toBe(true);
    expect(rows[1]!.rto.met).toBeNull();
    const slow = compareToTargets({ ...m, rtoMs: 5 * HOUR_MS, rpoMs: 25 * HOUR_MS })[0]!;
    expect(slow.rto.met).toBe(false);
    expect(slow.rpo.met).toBe(false);
    expect(renderTargetsTable(m)).toContain('| 4 h 0 min | 1 min 30 s | met |');
  });

  it('formats durations for the report', () => {
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(4_500)).toBe('4.5 s');
    expect(formatDuration(90_000)).toBe('1 min 30 s');
    expect(formatDuration(4 * HOUR_MS)).toBe('4 h 0 min');
    expect(formatDuration(null)).toBe('n/a');
  });
});
