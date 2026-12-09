/**
 * PRC-L145 (topic 12): report schedule next-run math runs in the tenant's timezone, and a
 * monthly schedule anchored on the 31st clamps to short months without drifting.
 */
import { describe, expect, it } from 'vitest';

import { CatalogueService } from './catalogue-service.js';
import { InMemoryReportBlobStore } from './blob-store.js';
import { InMemoryReportStore } from './report-store.js';
import { computeNextRunAt } from './scheduler.js';

const IST = 'Asia/Kolkata';

describe('PRC-L145 computeNextRunAt', () => {
  it('daily: the next local day at the local hour', () => {
    // 20:00 UTC on 30 Nov is 01:30 on 1 Dec in India; next run 06:00 IST on 2 Dec.
    const next = computeNextRunAt('daily', new Date('2026-11-30T20:00:00Z'), 6, {
      timeZone: IST,
    });
    expect(next.toISOString()).toBe('2026-12-02T00:30:00.000Z');
  });

  it('weekly: seven local days later', () => {
    const next = computeNextRunAt('weekly', new Date('2026-11-30T20:00:00Z'), 9, {
      timeZone: IST,
    });
    expect(next.toISOString()).toBe('2026-12-08T03:30:00.000Z');
  });

  it('monthly on the 31st: last day of short months, then back to the 31st', () => {
    const anchorDay = 31;
    const feb = computeNextRunAt('monthly', new Date('2027-01-31T01:00:00Z'), 6, {
      timeZone: IST,
      anchorDay,
    });
    expect(feb.toISOString()).toBe('2027-02-28T00:30:00.000Z');
    const mar = computeNextRunAt('monthly', feb, 6, { timeZone: IST, anchorDay });
    expect(mar.toISOString()).toBe('2027-03-31T00:30:00.000Z');
    const apr = computeNextRunAt('monthly', mar, 6, { timeZone: IST, anchorDay });
    expect(apr.toISOString()).toBe('2027-04-30T00:30:00.000Z');
    const dec = computeNextRunAt('monthly', new Date('2027-11-30T20:00:00Z'), 6, {
      timeZone: IST,
      anchorDay: 1,
    });
    // 1 Dec local + 1 month = 1 Jan of the next year.
    expect(dec.toISOString()).toBe('2028-01-01T00:30:00.000Z');
  });

  it('keeps UTC when no timezone is given (unchanged default)', () => {
    expect(computeNextRunAt('daily', new Date('2026-11-30T20:00:00Z'), 6).toISOString()).toBe(
      '2026-12-01T06:00:00.000Z',
    );
  });

  it('handles a daylight-saving zone at the local hour', () => {
    // New York leaves DST on 1 Nov 2026; 06:00 local on 2 Nov is 11:00 UTC.
    const next = computeNextRunAt('daily', new Date('2026-11-01T12:00:00Z'), 6, {
      timeZone: 'America/New_York',
    });
    expect(next.toISOString()).toBe('2026-11-02T11:00:00.000Z');
  });
});

describe('PRC-L145 CatalogueService schedules use the tenant timezone', () => {
  it('createSchedule computes the first run in the tenant zone', async () => {
    const service = new CatalogueService(
      new InMemoryReportStore(),
      new InMemoryReportBlobStore(),
      undefined,
      undefined,
      undefined,
      { timeZone: async () => IST },
    );
    const before = Date.now();
    const schedule = await service.createSchedule('tenant-l145', 'actor', {
      reportKey: 'attendance_summary',
      format: 'csv',
      cadence: 'daily',
      hour: 6,
    });
    // 06:00 IST is 00:30 UTC.
    expect(schedule.nextRunAt.getUTCHours()).toBe(0);
    expect(schedule.nextRunAt.getUTCMinutes()).toBe(30);
    expect(schedule.nextRunAt.getTime()).toBeGreaterThan(before);
  });
});
