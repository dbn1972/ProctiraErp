/**
 * PRC-L251 (topic 20, Option A): transport and workflow create calls carry an
 * Idempotency-Key, so a re-submitted create is replayed by the gateway Redis
 * idempotency (one row) and a changed payload gets a fresh key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayFetch = vi.hoisted(() => vi.fn());
vi.mock('./gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./gateway')>()),
  gatewayFetch,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { createSubmitKeyTracker } from '@/lib/sync/submit-idempotency-key';
import {
  createTransportRouteAction,
  createTransportVehicleAction,
} from '@/app/(dashboard)/transport/actions';
import { createWorkflowDefinitionAction } from '@/app/(dashboard)/workflows/actions';

const KEY = '7d1c3a52-5b8e-4f0a-9c2d-1e6f4b8a9c01';

function headerOf(callIndex: number): string | null {
  const init = gatewayFetch.mock.calls[callIndex]?.[1] as { headers?: HeadersInit } | undefined;
  return new Headers(init?.headers).get('Idempotency-Key');
}

beforeEach(() => {
  gatewayFetch.mockReset();
  gatewayFetch.mockResolvedValue({ status: 201, ok: true, data: { id: 'new-id' } });
});

describe('create idempotency key (PRC-L251)', () => {
  it('reuses the key for the same payload, rotates it for a changed payload or after success', () => {
    let n = 0;
    const tracker = createSubmitKeyTracker(() => `key-${++n}`);
    const payload = { name: 'North loop', days: ['monday'] };
    expect(tracker.keyFor(payload)).toBe('key-1');
    expect(tracker.keyFor({ ...payload })).toBe('key-1');
    expect(tracker.keyFor({ ...payload, name: 'South loop' })).toBe('key-2');
    tracker.rotate();
    expect(tracker.keyFor({ ...payload, name: 'South loop' })).toBe('key-3');
  });

  it('a transport route create sends the form key as the gateway Idempotency-Key', async () => {
    const result = await createTransportRouteAction(
      {
        name: 'North loop',
        startLocation: 'Depot',
        endLocation: 'Gate',
        operatingDays: ['monday'],
      },
      { idempotencyKey: KEY },
    );
    expect(result.status).toBe('success');
    expect(gatewayFetch.mock.calls[0]?.[0]).toBe('/transport/routes');
    expect(headerOf(0)).toBe(KEY);
  });

  it('a transport vehicle create sends the form key as the gateway Idempotency-Key', async () => {
    const result = await createTransportVehicleAction(
      { registrationNumber: 'KA-01-T-0001', capacity: 40 },
      { idempotencyKey: KEY },
    );
    expect(result.status).toBe('success');
    expect(gatewayFetch.mock.calls[0]?.[0]).toBe('/transport/vehicles');
    expect(headerOf(0)).toBe(KEY);
  });

  it('a workflow definition create sends the form key as the gateway Idempotency-Key', async () => {
    const result = await createWorkflowDefinitionAction(
      {
        name: 'Leave approval',
        module: 'staff',
        steps: [{ name: 'Head', approverRole: 'principal' }],
      } as never,
      { idempotencyKey: KEY },
    );
    expect(result.status).toBe('success');
    expect(gatewayFetch.mock.calls[0]?.[0]).toBe('/workflows/definitions');
    expect(headerOf(0)).toBe(KEY);
  });

  it('rejects a malformed key without calling the gateway', async () => {
    const result = await createTransportVehicleAction(
      { registrationNumber: 'KA-01-T-0001', capacity: 40 },
      { idempotencyKey: 'not-a-uuid' },
    );
    expect(result).toEqual({ status: 'error', message: 'Invalid idempotency key' });
    expect(gatewayFetch).not.toHaveBeenCalled();
  });
});
