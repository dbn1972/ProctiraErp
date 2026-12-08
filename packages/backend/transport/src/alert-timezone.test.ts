/**
 * PRC-M440: schedule HH:MM (route departure, stop pickup) are the school's wall-clock times,
 * and the default trip date is the school's date, not UTC.
 */
import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';

import {
  combineDateAndHm,
  evaluateTransportAlerts,
  type EvaluatorRule,
} from './alert-evaluator.js';
import { InMemoryTransportRepository } from './in-memory-repository.js';
import { TransportService } from './transport-service.js';

const ROUTE = 'route-1';
const missRule: EvaluatorRule = {
  id: 'rule-miss',
  kind: 'missed_pickup',
  threshold: 5,
  routeId: ROUTE,
  isActive: true,
};
const delayRule: EvaluatorRule = {
  id: 'rule-delay',
  kind: 'delay_minutes',
  threshold: 10,
  routeId: ROUTE,
  isActive: true,
};

describe('combineDateAndHm in the school timezone (PRC-M440)', () => {
  it('converts local HH:MM to the UTC instant', () => {
    expect(combineDateAndHm('2026-09-09', '07:30', 'Asia/Kolkata')?.toISOString()).toBe(
      '2026-09-09T02:00:00.000Z',
    );
    expect(combineDateAndHm('2026-09-09', '07:30')?.toISOString()).toBe('2026-09-09T07:30:00.000Z');
  });

  it('follows the zone offset of that date across DST', () => {
    expect(combineDateAndHm('2026-01-15', '07:30', 'America/New_York')?.toISOString()).toBe(
      '2026-01-15T12:30:00.000Z',
    );
    expect(combineDateAndHm('2026-03-09', '07:30', 'America/New_York')?.toISOString()).toBe(
      '2026-03-09T11:30:00.000Z',
    );
  });

  it('returns null for an invalid zone or time', () => {
    expect(combineDateAndHm('2026-09-09', '07:30', 'Not/AZone')).toBeNull();
    expect(combineDateAndHm('2026-09-09', '7:30', 'Asia/Kolkata')).toBeNull();
  });
});

describe('evaluateTransportAlerts with a school timezone (PRC-M440)', () => {
  const base = {
    tripDate: '2026-09-09',
    stops: [{ id: 'stop-1', routeId: ROUTE, latitude: null, longitude: null, pickupTime: '07:15' }],
    attendance: [],
    assignments: [{ studentId: 'student-1', routeId: ROUTE, stopId: 'stop-1' }],
    routeDeparture: { [ROUTE]: '07:30' },
  };

  it('no missed-pickup alert before the local pickup time (New York 04:00 local)', () => {
    const drafts = evaluateTransportAlerts({
      ...base,
      now: new Date('2026-09-09T08:00:00.000Z'),
      pings: [],
      rules: [missRule],
      timeZone: 'America/New_York',
    });
    expect(drafts).toEqual([]);
  });

  it('raises the missed-pickup alert after the local pickup time (IST 07:30)', () => {
    const drafts = evaluateTransportAlerts({
      ...base,
      now: new Date('2026-09-09T02:00:00.000Z'),
      pings: [],
      rules: [missRule],
      timeZone: 'Asia/Kolkata',
    });
    expect(drafts.map((d) => d.kind)).toEqual(['missed_pickup']);
  });

  it('raises a delay alert against the local departure (07:30 IST, ping 07:50 IST)', () => {
    const drafts = evaluateTransportAlerts({
      ...base,
      assignments: [],
      now: new Date('2026-09-09T02:25:00.000Z'),
      pings: [
        {
          vehicleId: 'bus-1',
          routeId: ROUTE,
          latitude: 12.97,
          longitude: 77.59,
          recordedAt: new Date('2026-09-09T02:20:00.000Z'),
        },
      ],
      rules: [delayRule],
      timeZone: 'Asia/Kolkata',
    });
    expect(drafts.map((d) => d.kind)).toEqual(['delay_minutes']);
    expect(drafts[0]!.payload['lateMinutes']).toBe(20);
  });
});

describe('TransportService.evaluateAlerts uses the tenant timezone (PRC-M440)', () => {
  it('defaults the trip date to the school date and reads pickup times as local', async () => {
    const tenant = uuidv4();
    const service = new TransportService(
      new InMemoryTransportRepository(),
      undefined,
      undefined,
      async () => 'Asia/Kolkata',
    );
    const route = await service.createRoute(tenant, {
      name: 'North Loop',
      startLocation: 'Depot',
      endLocation: 'School',
      operatingDays: ['thursday'],
      departureTime: '05:10',
    });
    const stop = await service.createStop(tenant, {
      routeId: route.id,
      name: 'Oak Street',
      stopOrder: 1,
      pickupTime: '05:00',
    });
    const studentId = uuidv4();
    await service.createStudentAssignment(
      tenant,
      { studentId, routeId: route.id, stopId: stop.id, startDate: '2026-09-01' },
      'officer-1',
    );
    await service.createAlertRule(tenant, { kind: 'missed_pickup', threshold: 5 });
    // 23:50Z on 9 Sep is 05:20 IST on 10 Sep: 20 min after the local 05:00 pickup.
    const result = await service.evaluateAlerts(tenant, {}, new Date('2026-09-09T23:50:00.000Z'));
    expect(result.data).toHaveLength(1);
    expect(result.data[0]!.payload.tripDate).toBe('2026-09-10');
  });
});
